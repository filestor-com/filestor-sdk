/** Pure presentation of bundled metadata. No operation execution or I/O.
 * `executionSupported:false` describes this discovery result, which executes
 * nothing, and `executionNote` says so in the output (FIX-49); `filestor call`
 * is the separate execution command, and `filestor operations check` (handled
 * with it, because it reads the operator configuration) reports whether a
 * call would be admitted. */
type Dictionary = Readonly<Record<string, unknown>>;
export type DiscoveryResult = Readonly<{ exitCode: 0 | 1 | 2; stdout: string; stderr: string }>;

const LIMIT = 1024 * 1024;
/** The fixed explanation of `executionSupported:false` (FIX-49). The MCP
 * companion's envelope carries the same text, so list and describe stay equal. */
const executionNote = 'executionSupported:false means this result is metadata and executed nothing. '
  + 'It does not say whether an operation can be called: operations check reports that.';
const common = { version: 1, executionSupported: false, executionNote, coverage: 'bundled-contract-only' } as const;
const groups = new Set(['schemas', 'responses', 'securitySchemes']);
const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);
// Read own enumerable data through entries; no runtime-computed member access.
const entry = (value: object, key: string): readonly [string, unknown] | undefined => Object.entries(value).find(([name]) => name === key);
const own = (value: Dictionary, key: string): unknown => {
  const found = entry(value, key);
  if (found === undefined) throw new Error('Invalid catalog');
  return found[1];
};
const object = (value: unknown): Dictionary => {
  if (!record(value)) throw new Error('Invalid catalog');
  return value;
};
// List is a summary. Describe retains the complete credential-specific wire
// contract and every source citation (mcp-discovery.md "Citation-free
// list", filestor-sdk issue #94).
function listMetadata(key: string, value: unknown): unknown {
  if (key !== 'x-filestor-logical-action') return value;
  const action = object(value);
  if (action.version !== 2) return value;
  if (!Array.isArray(action.mappings)) throw new Error('Invalid logical mappings');
  return { ...action, mappings: action.mappings.map(value => {
    const { wire, ...summary } = object(value);
    void wire;
    return summary;
  }) };
}
// A citation is an array of source references; anything else under a
// citation key fails closed rather than being dropped unseen.
const citation = (value: unknown): boolean => Array.isArray(value)
  && value.every(item => record(item) && typeof item.file === 'string' && typeof item.line === 'number');
function withoutCitations(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCitations);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => {
    if (key !== 'source') return true;
    if (!citation(item)) throw new Error('Invalid citation');
    return false;
  }).map(([key, item]) => [key, withoutCitations(item)]));
}
const listed = ([key, item]: readonly [string, unknown]): boolean => {
  if (key !== 'x-filestor-source') return true;
  if (!citation(item)) throw new Error('Invalid citation');
  return false;
};
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
/** Every discovery error carries the execution envelope's common members
 * (FIX-63): `code`, `exitCode`, `operationId` (a catalog key once describe
 * resolved one, otherwise null) and `outcomeUnknown`, always false because
 * discovery sends nothing. Its own fixed members go between them. */
const errorText = (code: string, exitCode: 1 | 2, operationId: string | null, fields: Dictionary = {}): string =>
  JSON.stringify({ version: 1, error: { code, exitCode, operationId, ...fields, outcomeUnknown: false } }) + '\n';
const diagnostic = (code: string, exitCode: 1 | 2, operationId: string | null = null): DiscoveryResult => ({
  exitCode, stdout: '', stderr: errorText(code, exitCode, operationId),
});
/** The command help of `usage.ts`, which the composition root supplies so
 * this formatter stays import-free (FIX-41), with the version selection and
 * the package version (FIX-49). Help and usage text are fixed forms selected
 * by command words; they never echo argv. */
export interface CommandUsage {
  readonly helpRequested: (argv: readonly string[]) => boolean;
  readonly helpFor: (argv: readonly string[]) => Dictionary | undefined;
  readonly usageFor: (argv: readonly string[]) => readonly string[];
  /** The help table's flag literal spelled like an argument, or undefined (FIX-56). */
  readonly flagNamed: (word: string | undefined) => string | undefined;
  /** The refusal of argv that selects no command, or undefined: an unknown
   * word (FIX-58) or a missing command word (FIX-70). */
  readonly commandRefusal: (argv: readonly string[]) => { readonly reason: 'unknown'; readonly flag?: string }
    | { readonly reason: 'missing'; readonly argument: 'command' | 'subcommand' } | undefined;
  readonly versionRequested: (argv: readonly string[]) => boolean;
  readonly sdkVersion: string;
}

function closure(operation: Dictionary, components: Dictionary): Dictionary {
  const owners = new Map<string, readonly [string, string]>();
  const queue: unknown[] = [operation];
  const visited = new WeakSet<object>();
  function include(group: string, name: string): void {
    if (!groups.has(group)) throw new Error('Invalid component');
    const value = own(object(own(components, group)), name);
    const key = JSON.stringify([group, name]);
    if (!owners.has(key)) {
      owners.set(key, [group, name]);
      queue.push(value);
    }
  }
  function reference(value: unknown): void {
    if (typeof value !== 'string' || !value.startsWith('#/components/')) throw new Error('Invalid reference');
    const tokens = value.slice(2).split('/').map(token => {
      if (/~(?![01])/u.test(token)) throw new Error('Invalid pointer');
      return token.replace(/~1/g, '/').replace(/~0/g, '~');
    });
    const group = tokens[1], name = tokens[2];
    if (tokens[0] !== 'components' || group === undefined || name === undefined) throw new Error('Invalid pointer');
    let target: unknown = { components };
    for (const token of tokens) {
      const found = target !== null && typeof target === 'object' ? entry(target, token) : undefined;
      if (found === undefined) throw new Error('Missing reference');
      target = found[1];
    }
    include(group, name);
  }
  if (Object.hasOwn(operation, 'security')) {
    const security = operation.security;
    if (!Array.isArray(security)) throw new Error('Invalid security');
    for (const requirement of security) {
      for (const name of Object.keys(object(requirement)).sort(compare)) include('securitySchemes', name);
    }
  }
  // The array iterator also visits owners appended during traversal.
  for (const value of queue) {
    if (value === null || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);
    if (record(value) && Object.hasOwn(value, '$ref')) reference(value.$ref);
    queue.push(...Object.values(value));
  }
  const result = new Map<string, [string, unknown][]>();
  for (const [group, name] of [...owners.values()].sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]))) {
    const members = result.get(group) ?? [];
    members.push([name, own(object(own(components, group)), name)]);
    result.set(group, members);
  }
  return Object.fromEntries([...result].map(([group, members]) => [group, Object.fromEntries(members)]));
}

/** Sorted string members of an own array property, or an empty list. */
function names(value: Dictionary, key: string): string[] {
  if (!Object.hasOwn(value, key)) return [];
  const found = own(value, key);
  if (!Array.isArray(found) || !found.every(item => typeof item === 'string')) throw new Error('Invalid input schema');
  return [...found].sort(compare);
}

/** The `--input` envelope of one operation (FIX-48), derived from its
 * generated input schema: each member it accepts (`path`, `query`,
 * `headers`, `body` and, for a multi-representation body, `mediaType`) with
 * whether the envelope requires it, in that order, and, for an object member, its property
 * names and required property names exactly as the OpenAPI names them. A
 * member that is not a plain object (an array, a union or a free-form body)
 * lists no properties; the full schema stays in `operation` and
 * `components`. `null` means the operation has no JSON input (a multipart
 * upload, which its file command sends). Names only, never values. */
const inputMembers = ['path', 'query', 'headers', 'body', 'mediaType'];
const memberRank = (member: string): number => {
  const rank = inputMembers.indexOf(member);
  if (rank < 0) throw new Error('Invalid input schema');
  return rank;
};
function inputEnvelope(schema: unknown): Dictionary | null {
  if (schema === undefined) return null;
  const value = object(schema);
  const definitions = Object.hasOwn(value, '$defs') ? object(own(value, '$defs')) : {};
  const required = names(value, 'required');
  // Ranking every member first refuses one outside the five even when alone.
  const members = Object.entries(object(own(value, 'properties'))).map(([member, item]) => [memberRank(member), member, item] as const);
  return Object.fromEntries(members.sort(([a], [b]) => a - b).map(([, member, item]) => {
    let target = object(item);
    if (Object.hasOwn(target, '$ref')) {
      const reference = own(target, '$ref');
      if (typeof reference !== 'string' || !reference.startsWith('#/$defs/')) throw new Error('Invalid input schema');
      target = object(own(definitions, reference.slice('#/$defs/'.length)));
    }
    const shape = target.type === 'object' && Object.hasOwn(target, 'properties')
      ? { properties: Object.keys(object(own(target, 'properties'))).sort(compare), requiredProperties: names(target, 'required') } : {};
    return [member, { required: required.includes(member), ...shape }];
  }));
}

function project(operationId: string, value: unknown): Dictionary {
  const operation = object(value), fields = Object.entries(operation);
  const extensions = fields.filter(([key]) => key.startsWith('x-filestor-')).sort(([a], [b]) => compare(a, b));
  return Object.fromEntries([['operationId', operationId], ['method', own(operation, 'method')], ['path', own(operation, 'path')],
    ...fields.filter(([key]) => key === 'security'), ...extensions.filter(listed).map(([key, item]) => [key, listMetadata(key, withoutCitations(item))])]);
}

export function discover(argv: readonly string[], catalog: Dictionary, components: Dictionary, usage: CommandUsage,
  inputSchemas: Dictionary): DiscoveryResult {
  // A usage error carries the refused flag's literal and a fixed reason
  // (FIX-56), the fixed name of a missing positional argument (FIX-63) or
  // command word (FIX-70), the fixed usage forms of the command argv names
  // and, for an unknown domain, the catalog's domain names (FIX-49).
  type Refusal = { readonly flag?: string | undefined; readonly argument?: 'operation-id' | 'command' | 'subcommand'; readonly reason?: 'missing' | 'invalid' | 'unknown' };
  const usageError = (refusal: Refusal = {}, domains?: readonly string[]): DiscoveryResult => ({
    exitCode: 2, stdout: '', stderr: errorText('USAGE', 2, null, { reason: refusal.reason, flag: refusal.flag, argument: refusal.argument,
      usage: usage.usageFor(argv), ...(domains === undefined ? {} : { domains }) }),
  });
  const missingId: Refusal = { argument: 'operation-id', reason: 'missing' };
  let resolved: string | null = null;
  // An argument the command does not accept, named only when it is a flag of the help table.
  const unknown = (word: string | undefined): Refusal => ({ flag: usage.flagNamed(word), reason: 'unknown' });
  const domainFlag = '--domain';
  try {
    const ids = Object.keys(object(catalog)).sort(compare);
    const envelope = { ...common, totalOperations: ids.length };
    // Each catalog domain (the prefix before an ID's first dot) with its
    // operation count, sorted like the IDs.
    const domainOf = (id: string): string => id.slice(0, id.indexOf('.'));
    const tally = new Map<string, number>();
    for (const id of ids) tally.set(domainOf(id), (tally.get(domainOf(id)) ?? 0) + 1);
    const counts = new Map([...tally].sort(([a], [b]) => compare(a, b)));
    let result: unknown;
    if (usage.helpRequested(argv)) {
      const help = usage.helpFor(argv);
      if (help === undefined) return usageError(usage.commandRefusal(argv));
      result = { ...envelope, ...help };
    } else if (usage.versionRequested(argv)) {
      result = { ...envelope, sdkVersion: usage.sdkVersion };
    } else if (argv[0] === 'operations' && argv[1] === 'domains') {
      if (argv.length !== 2) return usageError(unknown(argv[2]));
      result = { ...envelope, domains: [...counts].map(([domain, operations]) => ({ domain, operations })) };
    } else if (argv[0] === 'operations' && argv[1] === 'list') {
      if (argv.length > 2 && argv[2] !== domainFlag) return usageError(unknown(argv[2]));
      if (argv.length === 3) return usageError({ flag: domainFlag, reason: 'missing' });
      if (argv.length > 4) return usageError(argv[4] === domainFlag ? { flag: domainFlag, reason: 'invalid' } : unknown(argv[4]));
      const domain = argv[3];
      if (domain !== undefined && !counts.has(domain)) return usageError({ flag: domainFlag, reason: 'invalid' }, [...counts.keys()]);
      const matches = ids.filter(id => domain === undefined || domainOf(id) === domain);
      result = { ...envelope, matchingOperations: matches.length, operations: matches.map(id => project(id, own(catalog, id))) };
    } else if (argv[0] === 'operations' && argv[1] === 'describe') {
      const operationId = argv[2];
      // No ID, or a flag in the ID position, is a missing ID, as for check and call.
      if (operationId === undefined) return usageError(missingId);
      if (argv.length > 3) return usageError(unknown(argv[3]));
      if (operationId.startsWith('-')) return usageError(missingId);
      // An ID outside the catalog is the same UNKNOWN_OPERATION, exit 2, that
      // check and call give (FIX-58), and is never echoed.
      if (!Object.hasOwn(catalog, operationId)) return diagnostic('UNKNOWN_OPERATION', 2);
      resolved = operationId;
      const operation = object(own(catalog, operationId));
      const schema = Object.hasOwn(object(inputSchemas), operationId) ? own(inputSchemas, operationId) : undefined;
      result = { ...envelope, operationId, operation, components: closure(operation, object(components)), input: inputEnvelope(schema) };
    } else return usageError(usage.commandRefusal(argv));
    const stdout = JSON.stringify(result) + '\n';
    if (new TextEncoder().encode(stdout).byteLength > LIMIT) return diagnostic('OUTPUT_LIMIT', 1, resolved);
    return { exitCode: 0, stdout, stderr: '' };
  } catch {
    return diagnostic('INTERNAL', 1, resolved);
  }
}
