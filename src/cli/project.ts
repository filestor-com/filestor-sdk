/**
 * The CLI's reviewed partial-failure rule (docs/design/cli-execution.md
 * section 5.4, decision D11; docs/design/transfer-helpers.md section 6,
 * decision D5). No I/O. The rule is the SDK's `summarizeBulkDelete`, and the
 * schema-driven public projection is the SDK's `projectResult`, both from
 * `@filestor/sdk/helpers` (docs/design/mcp-execution.md decision D7); this
 * module imports only the summary.
 */
import { summarizeBulkDelete } from '@filestor/sdk/helpers';
import type { BulkDeleteResponse } from '@filestor/sdk/helpers';

type Dictionary = Readonly<Record<string, unknown>>;

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);
// Read own enumerable data through entries; no runtime-computed member access.
const member = (value: Dictionary, key: string): unknown => Object.entries(value).find(([name]) => name === key)?.[1];

/** Operations with a reviewed partial-failure rule (section 5.4, transfer D5). */
export const partialFailureOperations: readonly string[] = ['files.bulkDelete'];

/**
 * `files.bulkDelete`: the SDK summary of the requested paths (the call's
 * `body.paths`) and the 200 payload. It is true when any entry failed or the
 * results do not match the request one-to-one in order, so a requested path
 * missing from the results is never reported as deleted (transfer D5, a
 * tightening of CLI D11). Every entry stays in the output. Null for every
 * other operation. Throws when the rule applies to a result without a
 * payload, or to an input without a dense `body.paths` array, so the caller
 * fails closed.
 */
export function partialFailure(operationId: string, input: unknown, result: unknown): boolean | null {
  if (!partialFailureOperations.includes(operationId)) return null;
  const data = record(result) ? member(result, 'data') : undefined;
  const body = record(input) ? member(input, 'body') : undefined;
  const paths = record(body) ? member(body, 'paths') : undefined;
  if (!record(data) || !Array.isArray(paths)) throw new Error('Invalid partial-failure result');
  return summarizeBulkDelete(paths as readonly string[], data as BulkDeleteResponse).partialFailure;
}
