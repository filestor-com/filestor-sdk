/**
 * The pure query scalar mapping of `filestor call` (docs/design/cli-execution.md
 * section 2.3.1, FIX-42). The CLI's JSON input may give a query parameter
 * whose wire schema is a string as a JSON number or Boolean, as the public
 * API reference types it. This module rewrites exactly those values to the
 * canonical wire text before the input reaches the typed client, which stays
 * the only validator and serializer:
 *
 * - a safe integer becomes its decimal text (`String(n)`: no exponent,
 *   fraction or `+` sign);
 * - `true` or `false` becomes `"true"` or `"false"` only when the
 *   parameter's schema `enum` lists that text, so no Boolean encoding is
 *   invented for a parameter whose server truthiness is not that literal
 *   domain (delegated-auth-foundation section 9);
 * - every other value, including non-integer and unsafe numbers, objects,
 *   arrays and null, is passed through unchanged, and the client's
 *   generated validator rejects it with its usual value-free issue.
 *
 * Only a declared `in: query` parameter whose schema is an object with
 * `type: "string"` qualifies; content-typed parameters and union schemas
 * (for example the raw Better Auth flags) never do. The input is copied,
 * never mutated, and nothing here reads or reports a value.
 */
type Dictionary = Readonly<Record<string, unknown>>;

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);
// Read own enumerable data through entries; no runtime-computed member access.
const member = (value: Dictionary, key: string): unknown => Object.entries(value).find(([name]) => name === key)?.[1];

/** The string schemas of the operation's declared query parameters, by name. */
function stringQuerySchemas(operation: Dictionary): Map<string, Dictionary> {
  const schemas = new Map<string, Dictionary>();
  const declared = member(operation, 'parameters');
  for (const parameter of Array.isArray(declared) ? declared : []) {
    if (!record(parameter) || member(parameter, 'in') !== 'query') continue;
    const name = member(parameter, 'name');
    const schema = member(parameter, 'schema');
    if (typeof name === 'string' && record(schema) && member(schema, 'type') === 'string') schemas.set(name, schema);
  }
  return schemas;
}

/** The canonical wire text for one admitted scalar, or undefined to pass the value through. */
function wireText(schema: Dictionary, value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? String(value) : undefined;
  if (typeof value !== 'boolean') return undefined;
  const text = value ? 'true' : 'false';
  const domain = member(schema, 'enum');
  return Array.isArray(domain) && domain.includes(text) ? text : undefined;
}

/**
 * Returns the input with qualifying query scalars rewritten (section 2.3.1).
 * The same value is returned when nothing qualifies; otherwise a fresh copy
 * of the input and its `query` object.
 */
export function mapQueryScalars(operation: Dictionary, input: unknown): unknown {
  if (!record(input)) return input;
  const query = member(input, 'query');
  if (!record(query)) return input;
  const schemas = stringQuerySchemas(operation);
  let changed = false;
  const mapped = Object.entries(query).map(([name, value]): [string, unknown] => {
    const schema = schemas.get(name);
    const text = schema === undefined ? undefined : wireText(schema, value);
    if (text === undefined) return [name, value];
    changed = true;
    return [name, text];
  });
  if (!changed) return input;
  // Object.fromEntries defines own data properties, so a parsed `__proto__`
  // key stays ordinary data, as the client's snapshot guard expects.
  return Object.fromEntries(Object.entries(input).map(([name, value]): [string, unknown] =>
    [name, name === 'query' ? Object.fromEntries(mapped) : value]));
}
