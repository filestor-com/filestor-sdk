/**
 * The schema-driven public projection of a typed-client result and the
 * contract outcome view (docs/design/cli-execution.md sections 5.2–5.4,
 * decision D6; docs/design/mcp-execution.md section 7.2, decisions D7 and
 * D10). One implementation shared by the CLI and MCP adapters. Pure: no
 * I/O, no `call`, no client and no authorization. It removes values from a
 * result the server already returned; the server still decides every call.
 *
 * - **Source.** The only input is the operation's `x-filestor-sensitive`
 *   output entries for the result's status. There is no substring, pattern
 *   or key-name redaction, and the classification does not matter: both
 *   `credential` and `personal-data` values are omitted, whatever their
 *   `handling`.
 * - **Body entries** are contract JSON Pointers ([whole-body
 *   sensitivity](../../docs/design/whole-body-sensitivity.md)): `""` removes
 *   the whole body, a matched member is removed with its entire subtree,
 *   and a pattern that selects array elements (its last token is `*`)
 *   removes the whole array. A `*` reaching a value that is not an array,
 *   or a named token reaching an array, fails closed by removing that
 *   value.
 * - **Header entries** remove the matched header (case-insensitively). A
 *   sensitive `Location` also removes `redirect.location`.
 * - **Copying.** The view is built from fresh objects and arrays of own
 *   enumerable data; the client's result is never mutated or shared. Own
 *   keys such as `__proto__` are copied as ordinary data.
 * - `omitted` lists, in contract order, the `{in, path}` pointer patterns
 *   that removed at least one present value. It never contains a value.
 */

type Dictionary = Readonly<Record<string, unknown>>;

/** A catalog operation as `@filestor/sdk/contract` exports it. Only its
 * `x-filestor-sensitive` output entries and `x-filestor-outcomes` are
 * read. */
export type ProjectionOperation = Readonly<Record<string, unknown>>;

/** A contract pointer pattern that removed a present value. */
export interface OmittedPointer {
  readonly in: 'body' | 'header';
  readonly path: string;
}

export interface PublicProjection {
  /** The public result: `kind`, `status`, then `data` or `location` when
   * not removed, then the remaining `headers`. */
  readonly view: Dictionary;
  readonly omitted: readonly OmittedPointer[];
}

/** A declared contract outcome with the contract's fixed message. */
export type OutcomeView = {
  readonly kind: string;
  readonly reason: string;
  readonly message: string;
};

interface Entry {
  readonly in: 'body' | 'header';
  readonly path: string;
  readonly tokens: readonly string[];
}

interface Active {
  readonly index: number;
  readonly rest: readonly string[];
}

type Pruned = { readonly removed: true } | { readonly removed: false; readonly value: unknown };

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
const wildcard = '*';
const removed: Pruned = { removed: true };

/** The tokens of a contract JSON Pointer: `""` has none; `~1` and `~0`
 * decode to `/` and `~`; any other `~` is invalid. */
function pointerTokens(path: string): readonly string[] {
  if (path === '') return [];
  if (!path.startsWith('/')) throw new Error('Invalid pointer');
  return path.slice(1).split('/').map((token) => {
    if (/~(?![01])/u.test(token)) throw new Error('Invalid pointer');
    return token.replace(/~1/gu, '/').replace(/~0/gu, '~');
  });
}

/** The operation's sensitive output entries that apply to `status`. An
 * entry without a status applies to every status. */
function outputEntries(operation: Dictionary, status: number): readonly Entry[] {
  const key = `${status}`;
  return list(member(object(member(operation, 'x-filestor-sensitive')), 'output')).flatMap((value) => {
    const entry = object(value);
    const location = member(entry, 'in'), path = member(entry, 'path'), applies = member(entry, 'status');
    if ((location !== 'body' && location !== 'header') || typeof path !== 'string') throw new Error('Invalid sensitive entry');
    if (applies !== undefined && typeof applies !== 'string') throw new Error('Invalid sensitive entry');
    if (applies !== undefined && applies !== key) return [];
    const tokens = pointerTokens(path);
    if (location === 'header' && tokens.length !== 1) throw new Error('Invalid sensitive header entry');
    return [{ in: location, path, tokens }];
  });
}

/** Copies `value` into fresh containers, removing every active pattern's
 * selection and recording the patterns that removed a present value. */
function prune(value: unknown, active: readonly Active[], hits: Set<number>): Pruned {
  const done = active.filter((item) => item.rest.length === 0);
  if (done.length > 0) {
    for (const item of done) hits.add(item.index);
    return removed;
  }
  if (Array.isArray(value)) {
    const elements = active.filter((item) => item.rest[0] === wildcard);
    const misplaced = active.filter((item) => item.rest[0] !== wildcard);
    // A pattern ending at `*` selects the elements: the whole array goes. A
    // named token cannot address an element: fail closed the same way.
    const whole = [...misplaced, ...elements.filter((item) => item.rest.length === 1)];
    if (whole.length > 0) {
      for (const item of whole) hits.add(item.index);
      return removed;
    }
    const next = elements.map((item) => ({ index: item.index, rest: item.rest.slice(1) }));
    const copies: unknown[] = [];
    for (const element of value) {
      const copy = prune(element, next, hits);
      // An element can only vanish through a fail-closed rule; the array goes.
      if (copy.removed) {
        for (const item of elements) hits.add(item.index);
        return removed;
      }
      copies.push(copy.value);
    }
    return { removed: false, value: copies };
  }
  if (record(value)) {
    const misplaced = active.filter((item) => item.rest[0] === wildcard);
    if (misplaced.length > 0) {
      for (const item of misplaced) hits.add(item.index);
      return removed;
    }
    const members: (readonly [string, unknown])[] = [];
    for (const [key, child] of Object.entries(value)) {
      const next = active.filter((item) => item.rest[0] === key).map((item) => ({ index: item.index, rest: item.rest.slice(1) }));
      const copy = prune(child, next, hits);
      if (!copy.removed) members.push([key, copy.value]);
    }
    // fromEntries defines own data properties, so `__proto__` stays data.
    return { removed: false, value: Object.fromEntries(members) };
  }
  // A primitive or null has no member left to select.
  return { removed: false, value };
}

/**
 * The public projection of one typed-client result of `operation`. A
 * `data`, `redirect` or `empty` result is projected; a `stream` result (its
 * bytes are never shown) or an invalid result or catalog entry throws, so
 * the caller fails closed.
 */
export function projectResult(operation: ProjectionOperation, result: unknown): PublicProjection {
  if (!record(result)) throw new Error('Invalid result');
  const kind = member(result, 'kind'), status = member(result, 'status'), headers = member(result, 'headers');
  if (typeof status !== 'number' || status % 1 !== 0 || !record(headers)) throw new Error('Invalid result');
  if (kind !== 'data' && kind !== 'redirect' && kind !== 'empty') throw new Error('Unprinted result kind');
  const entries = outputEntries(operation, status);
  const hits = new Set<number>();
  const view: (readonly [string, unknown])[] = [['kind', kind], ['status', status]];
  if (kind === 'data') {
    const body = entries.flatMap((entry, index) => entry.in === 'body' ? [{ index, rest: entry.tokens }] : []);
    const data = prune(member(result, 'data'), body, hits);
    if (!data.removed) view.push(['data', data.value]);
  }
  const named = entries.flatMap((entry, index) => {
    const name = entry.in === 'header' ? entry.tokens[0] : undefined;
    return name === undefined ? [] : [{ index, name: name.toLowerCase() }];
  });
  if (kind === 'redirect') {
    const location = member(result, 'location');
    if (typeof location !== 'string') throw new Error('Invalid result');
    const matched = named.filter((item) => item.name === 'location');
    if (matched.length === 0) view.push(['location', location]);
    for (const item of matched) hits.add(item.index);
  }
  const kept: (readonly [string, string])[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string') continue;
    const matched = named.filter((item) => item.name === name.toLowerCase());
    if (matched.length === 0) kept.push([name, value]);
    for (const item of matched) hits.add(item.index);
  }
  view.push(['headers', Object.fromEntries(kept)]);
  // `in` is `body` or `header`, so the separator makes the key unambiguous.
  const seen = new Set<string>();
  const omitted: OmittedPointer[] = [];
  entries.forEach((entry, index) => {
    const key = `${entry.in} ${entry.path}`;
    if (!hits.has(index) || seen.has(key)) return;
    seen.add(key);
    omitted.push({ in: entry.in, path: entry.path });
  });
  return { view: Object.fromEntries(view), omitted };
}

/** The view of a client `outcome`: its kind and reason with the contract's
 * fixed message for the same status, kind and reason, or undefined when the
 * contract declares no such entry. */
export function outcomeView(operation: ProjectionOperation, status: number, outcome: unknown): OutcomeView | undefined {
  if (!record(outcome)) return undefined;
  const kind = member(outcome, 'kind'), reason = member(outcome, 'reason');
  if (typeof kind !== 'string' || typeof reason !== 'string') return undefined;
  const declared = member(operation, 'x-filestor-outcomes');
  if (declared === undefined) return undefined;
  for (const value of list(declared)) {
    const entry = object(value);
    const message = member(entry, 'message');
    if (member(entry, 'status') === `${status}` && member(entry, 'kind') === kind && member(entry, 'reason') === reason
      && typeof message === 'string') return { kind, reason, message };
  }
  return undefined;
}
