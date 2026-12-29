/** Pure, bundled-contract projection. No application calls or infrastructure. */
type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_METADATA');
  return value as RecordValue;
};
// Read own enumerable data through entries; no runtime-computed member access.
const entry = (value: object, key: string): readonly [string, unknown] | undefined => Object.entries(value).find(([name]) => name === key);
const own = (value: RecordValue, key: string): unknown => {
  const found = entry(value, key);
  if (found === undefined) throw new Error('INVALID_METADATA');
  return found[1];
};
// List is a summary. Describe retains the complete credential-specific wire
// contract and every source citation (mcp-discovery.md "Citation-free
// list", filestor-sdk issue #94). The CLI list applies the same projection.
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
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
// A citation is an array of source references; anything else under a
// citation key fails closed rather than being dropped unseen.
const citation = (value: unknown): boolean => Array.isArray(value)
  && value.every(item => record(item) && typeof item.file === 'string' && typeof item.line === 'number');
function withoutCitations(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCitations);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => {
    if (key !== 'source') return true;
    if (!citation(item)) throw new Error('INVALID_METADATA');
    return false;
  }).map(([key, item]) => [key, withoutCitations(item)]));
}
const listed = ([key, item]: readonly [string, unknown]): boolean => {
  if (key !== 'x-filestor-source') return true;
  if (!citation(item)) throw new Error('INVALID_METADATA');
  return false;
};
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
/** Sorted string members of an own array property, or an empty list. */
function names(value: RecordValue, key: string): string[] {
  if (!Object.hasOwn(value, key)) return [];
  const found = own(value, key);
  if (!Array.isArray(found) || !found.every(item => typeof item === 'string')) throw new Error('INVALID_METADATA');
  return [...found].sort(compare);
}
const inputMembers = ['path', 'query', 'headers', 'body', 'mediaType'];
const memberRank = (member: string): number => {
  const rank = inputMembers.indexOf(member);
  if (rank < 0) throw new Error('INVALID_METADATA');
  return rank;
};
/** The operation's input envelope (FIX-48), the CLI describe's `input`:
 * each member of the generated input schema with whether it is required
 * and, for an object member, its property names and required property
 * names; `null` without a JSON input (a multipart upload). */
function inputEnvelope(schema: unknown): RecordValue | null {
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
      if (typeof reference !== 'string' || !reference.startsWith('#/$defs/')) throw new Error('INVALID_METADATA');
      target = object(own(definitions, reference.slice('#/$defs/'.length)));
    }
    const shape = target.type === 'object' && Object.hasOwn(target, 'properties')
      ? { properties: Object.keys(object(own(target, 'properties'))).sort(compare), requiredProperties: names(target, 'required') } : {};
    return [member, { required: required.includes(member), ...shape }];
  }));
}
/** The CLI discovery envelope's fixed explanation of `executionSupported:false`
 * (FIX-49), so list and describe stay equal to `filestor operations list|describe`. */
const executionNote = 'executionSupported:false means this result is metadata and executed nothing. '
  + 'It does not say whether an operation can be called: operations check reports that.';
const envelope = { version: 1, executionSupported: false, executionNote, coverage: 'bundled-contract-only' } as const;
export const RESULT_LIMIT = 1024 * 1024 - 65536 - 256;
export const toolNames = ['filestor_operations_list', 'filestor_operations_describe'] as const;
export function toolDefinitions(catalog: RecordValue) {
  const ids = Object.keys(catalog).sort(compare), domains = [...new Set(ids.map(id => id.split('.')[0]!))].sort(compare);
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  return [
    { name: toolNames[0], description: 'Inspect bundled operation metadata. structuredContent holds the complete list; the text block is a compact operationId/method/path index. Describe one operation for its complete metadata. Application execution is unavailable.', annotations,
      inputSchema: { type: 'object' as const, properties: { domain: { type: 'string', enum: domains } }, additionalProperties: false } },
    { name: toolNames[1], description: 'Inspect a bundled operation, its complete schema closure and its input envelope (the path, query, headers and body members it takes). Application execution is unavailable.', annotations,
      inputSchema: { type: 'object' as const, properties: { operationId: { type: 'string', enum: ids } }, required: ['operationId'], additionalProperties: false } },
  ];
}
function closure(operation: RecordValue, components: RecordValue) {
  const result = new Map<string, Map<string, unknown>>(), included = new Set<string>();
  const queue: unknown[] = [operation], visited = new WeakSet<object>();
  const include = (group: string, name: string) => {
    if (!['schemas', 'responses', 'securitySchemes'].includes(group)) throw new Error('INVALID_METADATA');
    const value = own(object(own(components, group)), name), key = JSON.stringify([group, name]);
    if (!included.has(key)) { included.add(key); result.set(group, (result.get(group) ?? new Map<string, unknown>()).set(name, value)); queue.push(value); }
  };
  if (Object.hasOwn(operation, 'security')) {
    if (!Array.isArray(operation.security)) throw new Error('INVALID_METADATA');
    for (const requirement of operation.security) for (const key of Object.keys(object(requirement))) include('securitySchemes', key);
  }
  // The array iterator also visits owners appended during traversal.
  for (const value of queue) {
    if (value === null || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);
    if (Object.hasOwn(value, '$ref')) {
      const ref = (value as RecordValue).$ref;
      if (typeof ref !== 'string' || !ref.startsWith('#/components/')) throw new Error('INVALID_METADATA');
      const tokens = ref.slice(2).split('/').map(token => {
        if (/~(?![01])/u.test(token)) throw new Error('INVALID_METADATA');
        return token.replace(/~1/g, '/').replace(/~0/g, '~');
      });
      if (tokens.length < 3) throw new Error('INVALID_METADATA');
      let target: unknown = { components };
      for (const token of tokens) {
        const found = target !== null && typeof target === 'object' ? entry(target, token) : undefined;
        if (found === undefined) throw new Error('INVALID_METADATA');
        target = found[1];
      }
      include(tokens[1]!, tokens[2]!);
    }
    queue.push(...Object.values(value));
  }
  const sorted = <T>(entries: Iterable<[string, T]>) => [...entries].sort(([a], [b]) => compare(a, b));
  return Object.fromEntries(sorted(result).map(([group, members]) => [group, Object.fromEntries(sorted(members))]));
}
export function toolError(code: 'INVALID_ARGUMENTS' | 'UNKNOWN_TOOL' | 'INTERNAL' | 'OUTPUT_LIMIT') {
  const data = { ...envelope, error: { code }, ...(code === 'OUTPUT_LIMIT' ? { truncated: true } : {}) };
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
}
export function callMetadata(name: string, args: unknown, catalog: RecordValue, components: RecordValue, inputSchemas: RecordValue) {
  if (name !== toolNames[0] && name !== toolNames[1]) return toolError('UNKNOWN_TOOL');
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) return toolError('INVALID_ARGUMENTS');
  try {
    // Read each own argument once; inherited or non-enumerable keys are absent.
    const input = new Map(Object.entries(object(args === undefined ? {} : args))), ids = Object.keys(catalog).sort(compare);
    let data: RecordValue, text: string;
    if (name === toolNames[0]) {
      const domain = input.get('domain');
      if ([...input.keys()].some(k => k !== 'domain') || (input.has('domain') && (typeof domain !== 'string' || !ids.some(id => id.split('.')[0] === domain)))) return toolError('INVALID_ARGUMENTS');
      const matches = ids.filter(id => domain === undefined || id.split('.')[0] === domain);
      const operations = matches.map(operationId => {
        const operation = object(own(catalog, operationId)), fields = Object.entries(operation);
        const extensions = fields.filter(([key]) => key.startsWith('x-filestor-')).sort(([a], [b]) => compare(a, b));
        return Object.fromEntries([['operationId', operationId], ['method', own(operation, 'method')], ['path', own(operation, 'path')],
          ...fields.filter(([key]) => key === 'security'), ...extensions.filter(listed).map(([key, item]) => [key, listMetadata(key, withoutCitations(item))])]) as RecordValue;
      });
      const counts = { ...envelope, totalOperations: ids.length, matchingOperations: matches.length };
      data = { ...counts, operations };
      // The complete list is structured. Its text block is a strict subset of
      // that same JSON, so the duplicate never doubles the list's response size.
      text = JSON.stringify({ ...counts, operations: operations.map(({ operationId, method, path }) => ({ operationId, method, path })) });
    } else {
      const operationId = input.get('operationId');
      if (input.size !== 1 || typeof operationId !== 'string' || !Object.hasOwn(catalog, operationId)) return toolError('INVALID_ARGUMENTS');
      const operation = object(own(catalog, operationId));
      const schema = Object.hasOwn(object(inputSchemas), operationId) ? own(inputSchemas, operationId) : undefined;
      data = { ...envelope, totalOperations: ids.length, operationId, operation, components: closure(operation, components), input: inputEnvelope(schema) };
      text = JSON.stringify(data);
    }
    const result = { content: [{ type: 'text' as const, text }], structuredContent: data };
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > RESULT_LIMIT) return toolError('OUTPUT_LIMIT');
    return result;
  } catch { return toolError('INTERNAL'); }
}
