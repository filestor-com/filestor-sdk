/**
 * Bulk delete (docs/design/transfer-helpers.md section 6, decisions D5 and
 * D6). The wire returns per-path results with no aggregate flag; the summary
 * derives one beside the unchanged payload. `partialFailure` is true when any
 * entry failed or the results do not match the request one-to-one in order,
 * so a requested path missing from the results is never reported as deleted.
 * `bulkDelete` makes exactly one `files.bulkDelete` call, never throws after
 * a 200, never splits a batch and never replays a failed call or entry.
 */
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationInput } from '../client/index.js';
import type { Components } from '../contract.js';
import { callOptionKeys, callOptions, closedRecord, denseArray, releaseResult, resultIs } from './options.js';
import type { Caller, ClientFor } from './options.js';

export type BulkDeleteResponse = Components['schemas']['BulkDeleteResponse'];

export interface BulkDeleteSummary {
  readonly status: 200;
  /** The client's payload, unchanged: not copied, frozen or filtered. */
  readonly data: BulkDeleteResponse;
  readonly partialFailure: boolean;
  readonly succeeded: number;
  readonly failed: number;
  /** Exactly one result per requested path, in request order, with an equal
   * `path`. Duplicate requested paths are paired by position. */
  readonly matchesRequest: boolean;
}

export interface BulkDeleteInput {
  readonly paths: readonly string[];
}

/** The summary of a snapshotted request and a payload. It reads the payload
 * without assuming its shape, so it cannot throw on a 200 from the client. */
function summary(requested: readonly unknown[], data: BulkDeleteResponse): BulkDeleteSummary {
  const results: unknown = data !== null && typeof data === 'object' ? (data as { results?: unknown }).results : undefined;
  let succeeded = 0;
  let failed = 0;
  let matchesRequest = Array.isArray(results) && results.length === requested.length;
  if (Array.isArray(results)) {
    for (const [index, entry] of results.entries()) {
      const record = entry !== null && typeof entry === 'object' ? entry as { path?: unknown; ok?: unknown } : {};
      if (record.ok === true) succeeded += 1;
      else if (record.ok === false) failed += 1;
      else matchesRequest = false;
      if (index >= requested.length || record.path !== requested.at(index)) matchesRequest = false;
    }
  }
  return Object.freeze({ status: 200, data, partialFailure: failed > 0 || !matchesRequest, succeeded, failed, matchesRequest });
}

/** Derives the bulk-delete summary from the requested paths and a
 * `files.bulkDelete` 200 payload. Pure; the payload is not modified. */
export function summarizeBulkDelete(requestedPaths: readonly string[], data: BulkDeleteResponse): BulkDeleteSummary {
  return summary(denseArray(requestedPaths, 'files.bulkDelete'), data);
}

/** One `files.bulkDelete` call and its summary. A client error (HTTP,
 * protocol, transport, timeout or abort) passes through unchanged, with
 * `outcomeUnknown` true after dispatch. */
export async function bulkDelete<M extends AuthMode>(client: ClientFor<M, 'files.bulkDelete'>, input: BulkDeleteInput,
  options?: CallOptions): Promise<BulkDeleteSummary> {
  const fields = closedRecord(input, ['paths'], 'files.bulkDelete', false);
  // Snapshotted before the call, so later mutation cannot change the summary.
  const paths = denseArray(fields.get('paths'), 'files.bulkDelete');
  const call = callOptions(closedRecord(options, callOptionKeys, 'files.bulkDelete', true), 'files.bulkDelete');
  const caller = client as unknown as Caller<'files.bulkDelete'>;
  const result = await caller.call('files.bulkDelete', { body: { paths: [...paths] } } as OperationInput<'files.bulkDelete'>, call);
  if (!resultIs(result, 'data', 200)) {
    releaseResult(result);
    throw new FilestorHelperError('UNEXPECTED_RESULT', 'files.bulkDelete', true, false);
  }
  return summary(paths, (result as { data: BulkDeleteResponse }).data);
}
