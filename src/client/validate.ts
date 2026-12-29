/**
 * Schema validation over a snapshot (docs/design/typed-client.md section 6.2)
 * using the generated standalone validators. Issues carry only a location,
 * a truncated pointer and a keyword: never values, schema fragments or Ajv
 * messages. Validation never coerces, inserts defaults or removes fields.
 */
import { operationValidators } from '../generated/validators.js';
import type { GeneratedValidator, OperationValidators, ValidatorEntry } from '../generated/validators.js';
import { allowedValuesOf, FilestorUnsupportedError, FilestorValidationError, maxIssues, patternHintOf, pointerTokens, truncatedPointer } from './errors.js';
import type { ClientMode, IssueLocation, ValidationIssue } from './errors.js';
import type { InputShape, InputSnapshot, ParameterNamespace } from './snapshot.js';

const table = new Map<string, OperationValidators>(Object.entries(operationValidators));

function entryFor(operationId: string, action = false): OperationValidators {
  const entry = table.get(operationId);
  if (entry === undefined) throw new FilestorUnsupportedError('UNKNOWN_OPERATION', null, null, null);
  return action ? entry.action ?? (() => { throw new FilestorUnsupportedError('UNKNOWN_OPERATION', null, null, null); })() : entry;
}

const entries = <T>(record: { readonly [key: string]: T } | undefined): Map<string, T> => new Map(Object.entries(record ?? {}));

/** The input shape of one operation, for the snapshot guard. */
export function inputShape(operationId: string, action = false): InputShape {
  const entry = entryFor(operationId, action);
  const namespaces = new Map<ParameterNamespace, ReadonlySet<string>>();
  if (entry.path) namespaces.set('path', new Set(entry.path.names));
  if (entry.query) namespaces.set('query', new Set(entry.query.names));
  if (entry.headers) namespaces.set('headers', new Set(entry.headers.names));
  const bodies = new Map<string, { readonly names: ReadonlySet<string>; readonly files: readonly string[] }>();
  for (const [mediaType, body] of entries(entry.body)) bodies.set(mediaType, { names: new Set(body.names), files: body.files ?? [] });
  return { operationId, namespaces, bodies };
}

export const maxJsonDepth = 100;
export const maxJsonNodes = 100_000;

/** Structural bound for parsed success JSON (section 7.3): containers nested
 * deeper than 100 or more than 100,000 values, found by an iterative walk
 * that never recurses. Returns the violated keyword, or undefined. */
export function jsonBoundViolation(value: unknown): 'max-depth' | 'max-nodes' | undefined {
  // Values are counted when queued, so a wide container is refused before
  // its members are queued.
  const pending: (readonly [unknown, number])[] = [[value, 0]];
  let nodes = 1;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [item, depth] = next;
    if (item === null || typeof item !== 'object') continue;
    if (depth > maxJsonDepth) return 'max-depth';
    const children = Object.values(item);
    nodes += children.length;
    if (nodes > maxJsonNodes) return 'max-nodes';
    for (const child of children) pending.push([child, depth + 1]);
  }
  return undefined;
}

/** Runs one generated validator and appends its value-free issues (section 6.2). */
export function collectIssues(validate: GeneratedValidator, value: unknown, location: IssueLocation, names: ReadonlySet<string>, issues: ValidationIssue[]): void {
  let valid: boolean;
  try {
    valid = validate(value);
  } catch {
    // A validator exception such as RangeError is reported without its value.
    issues.push({ location, pointer: '', keyword: 'validator-error' });
    return;
  }
  if (valid) return;
  for (const error of validate.errors ?? []) {
    if (issues.length >= maxIssues) return;
    // A `required` failure points at the missing property (FIX-52). Its name
    // comes from the schema's `required` list, and the truncation still
    // stops at the first segment that is not a declared property name.
    const tokens = pointerTokens(error.instancePath);
    const missing = error.keyword === 'required' ? error.params?.missingProperty : undefined;
    if (typeof missing === 'string') tokens.push(missing);
    // An `enum` failure lists the schema's own values when the list is short
    // (FIX-59). Ajv's `allowedValues` is the schema's `enum` array: the
    // generator enables no `$data`, so it never comes from the instance.
    // A `pattern` failure says what the pattern admits (FIX-70). Ajv's
    // `pattern` is the schema's own pattern, looked up in a reviewed table;
    // a pattern outside the table adds nothing.
    const hint = error.keyword === 'pattern' ? patternHintOf(error.params?.pattern) : undefined;
    const allowedValues = error.keyword === 'enum' ? allowedValuesOf(error.params?.allowedValues) : hint?.allowedValues;
    issues.push({ location, pointer: truncatedPointer(tokens, names), keyword: error.keyword, ...(hint === undefined ? {} : { expected: hint.expected }),
      ...(allowedValues === undefined ? {} : { allowedValues }) });
  }
  if (!validate.errors?.length && issues.length < maxIssues) issues.push({ location, pointer: '', keyword: 'schema' });
}

function namespace(entry: ValidatorEntry | undefined, value: unknown, location: IssueLocation, issues: ValidationIssue[]): void {
  // An omitted namespace validates as empty, so its required parameters fail.
  if (entry) collectIssues(entry.validate, value ?? {}, location, new Set(entry.names), issues);
}

/** An unknown body representation, listing the declared media types (FIX-59). */
function mediaTypeIssue(entry: OperationValidators): ValidationIssue {
  const allowedValues = allowedValuesOf(Object.keys(entry.body ?? {}));
  return { location: 'input', pointer: '/mediaType', keyword: 'enum', ...(allowedValues === undefined ? {} : { allowedValues }) };
}

/** Validates every namespace of a snapshot; throws one value-free error. */
export function validateInput(operationId: string, snapshot: InputSnapshot, action = false): void {
  const entry = entryFor(operationId, action);
  const issues: ValidationIssue[] = [];
  namespace(entry.path, snapshot.path, 'path', issues);
  namespace(entry.query, snapshot.query, 'query', issues);
  namespace(entry.headers, snapshot.headers, 'headers', issues);
  if (snapshot.mediaType !== undefined) {
    const body = entries(entry.body).get(snapshot.mediaType);
    if (body === undefined) issues.push(mediaTypeIssue(entry));
    else collectIssues(body.validate, snapshot.body, 'body', new Set(body.names), issues);
  } else if (entry.bodyRequired === true && issues.length < maxIssues) {
    // A missing required body names the envelope member, after the
    // namespaces' own issues, so `{}` reports every missing member (FIX-59).
    issues.push({ location: 'input', pointer: '/body', keyword: 'required' });
  }
  if (issues.length) throw new FilestorValidationError(operationId, issues);
}

/** Own enumerable data of a metadata record, looked up by exact key. */
function member(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  for (const [name, entry] of Object.entries(value)) if (name === key) return entry;
  return undefined;
}

/** One proof branch: a principal and the capability terms (`in:path`) it requires. */
export interface ProofBranch {
  readonly principal: string;
  readonly all: readonly string[];
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * The proof branches of an operation, derived exactly as the contract
 * validator does (`validateProof` in scripts/lib/proof.mjs; L1d design
 * section 5.6): with `x-filestor-proof`, its explicit branches; without it,
 * one implicit branch per accepted principal, each requiring every
 * capability term of `x-filestor-capabilities`, keyed `in:path`.
 */
export function proofBranches(operation: unknown): ProofBranch[] {
  const proof = member(operation, 'x-filestor-proof');
  if (proof !== undefined) {
    const branches = member(proof, 'branches');
    if (!Array.isArray(branches)) return [];
    return branches.map((branch) => ({ principal: text(member(branch, 'principal')), all: strings(member(branch, 'all')) }));
  }
  const capabilities = member(operation, 'x-filestor-capabilities');
  const keys = Array.isArray(capabilities) ? capabilities.map((term) => `${text(member(term, 'in'))}:${text(member(term, 'path'))}`) : [];
  return strings(member(member(operation, 'x-filestor-auth'), 'accepted')).map((principal) => ({ principal, all: [...keys] }));
}

// The principals each client mode can present (typed-client.md section 3.2):
// a session client presents its session or nothing, a token client its token
// or nothing, and a none client nothing.
const presentable = new Map<ClientMode, readonly string[]>([['none', ['none']], ['session', ['session', 'none']], ['apiToken', ['apiToken', 'none']]]);
const decodePointerToken = (token: string): string => token.split('~1').join('/').split('~0').join('~');

/**
 * L1d decision D18: refuses, before the cookie jar or `fetch`, a header
 * parameter that is a capability term when no proof branch requiring that
 * term has a principal the configured mode can present. A header that is not
 * a capability term is never refused here. The error is value-free.
 */
export function refuseForeignCapabilityHeaders(operationId: string, operation: unknown, mode: ClientMode, snapshot: InputSnapshot): void {
  const headers = snapshot.headers;
  if (headers === undefined) return;
  const principals = presentable.get(mode) ?? [];
  const branches = proofBranches(operation);
  const capabilities = member(operation, 'x-filestor-capabilities');
  const issues: ValidationIssue[] = [];
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    const terms = (Array.isArray(capabilities) ? capabilities : [])
      .filter((term) => member(term, 'in') === 'header')
      .map((term) => text(member(term, 'path')))
      .filter((path) => path.startsWith('/') && !path.slice(1).includes('/') && decodePointerToken(path.slice(1)).toLowerCase() === lower)
      .map((path) => `header:${path}`);
    if (terms.length === 0) continue;
    const reachable = branches.some((branch) => principals.includes(branch.principal) && terms.some((term) => branch.all.includes(term)));
    if (!reachable && issues.length < maxIssues) issues.push({ location: 'headers', pointer: `/${name}`, keyword: 'principal' });
  }
  if (issues.length) throw new FilestorValidationError(operationId, issues);
}

/** The contract-cased names of the headers declared for a success status,
 * excluding the transport-owned Set-Cookie. */
export function responseHeaderNames(operationId: string, status: string, action = false): readonly string[] {
  return entries(entryFor(operationId, action).responseHeaders).get(status)?.names ?? [];
}

/** Validates the declared success headers present on a response, keyed by
 * contract name: required headers must be present and present headers must
 * match their schema. Returns value-free issues (empty when valid). */
export function responseHeaderIssues(operationId: string, status: string, headers: Readonly<Record<string, string>>, action = false): ValidationIssue[] {
  const entry = entries(entryFor(operationId, action).responseHeaders).get(status);
  const issues: ValidationIssue[] = [];
  if (entry) collectIssues(entry.validate, headers, 'headers', new Set(entry.names), issues);
  return issues;
}

/**
 * Validates a decoded JSON success payload against its status schema, after
 * the structural bound. Returns value-free issues (empty when valid). The transport slice raises
 * `UNEXPECTED_REPRESENTATION` for a nonempty result.
 */
export function responseIssues(operationId: string, status: string, data: unknown, action = false): ValidationIssue[] {
  const response = entries(entryFor(operationId, action).responses).get(status);
  if (response === undefined) return [{ location: 'body', pointer: '', keyword: 'status' }];
  // Parsed JSON is structurally bounded before any generated validator runs.
  const bound = jsonBoundViolation(data);
  if (bound !== undefined) return [{ location: 'body', pointer: '', keyword: bound }];
  const issues: ValidationIssue[] = [];
  collectIssues(response.validate, data, 'body', new Set(response.names), issues);
  return issues;
}
