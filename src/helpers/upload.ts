/**
 * Upload from a Blob (docs/design/transfer-helpers.md section 7.1, decisions
 * D7–D9). One `files.upload` call with an explicit filename and an explicit
 * `exclusive`: true unless `overwrite: true`, so a collision is the server's
 * 409 rather than a silent replacement. The client applies the FilePart rules
 * (genuine Blob, canonicalization, filename checks); the helper does not
 * repeat them. An optional `maxBytes` refuses a larger Blob, by its intrinsic
 * size, before dispatch. `files.upload` is not retry-safe: a `retry` option
 * has no effect, and nothing is replayed.
 */
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationInput, OperationResult } from '../client/index.js';
import { byteLimit, callOptionKeys, callOptions, closedRecord, intrinsicBlobSize, invalidOptions, releaseResult, resultIs } from './options.js';
import type { Caller, ClientFor } from './options.js';

export interface UploadBlobInput {
  readonly targetDir: string;
  /** The stored name; required, so the WHATWG default `blob` is never used. */
  readonly filename: string;
  readonly data: Blob;
  /** Send `exclusive: false` and let the server replace an existing object. */
  readonly overwrite?: boolean;
  /** Integer 0 to `Number.MAX_SAFE_INTEGER`; no default. */
  readonly maxBytes?: number;
}

const inputKeys: readonly string[] = ['targetDir', 'filename', 'data', 'overwrite', 'maxBytes'];

/** Uploads one Blob into `targetDir` and returns the client's 201 result. A
 * client error passes through unchanged, with `outcomeUnknown` true after
 * dispatch except for a reviewed pre-effect refusal (typed-client 2.5). */
export async function uploadBlob<M extends AuthMode>(client: ClientFor<M, 'files.upload'>, input: UploadBlobInput,
  options?: CallOptions): Promise<OperationResult<'files.upload'>> {
  const fields = closedRecord(input, inputKeys, 'files.upload', false);
  const overwrite = fields.has('overwrite') ? fields.get('overwrite') : false;
  if (typeof overwrite !== 'boolean') throw invalidOptions('files.upload');
  const maxBytes = byteLimit(fields, 'maxBytes', 'files.upload');
  const call = callOptions(closedRecord(options, callOptionKeys, 'files.upload', true), 'files.upload');
  const data = fields.get('data');
  if (maxBytes !== undefined) {
    // A value that is not a genuine Blob has no intrinsic size; the client
    // refuses it before dispatch.
    const size = intrinsicBlobSize(data);
    if (size !== undefined && size > maxBytes) throw new FilestorHelperError('SOURCE_TOO_LARGE', 'files.upload', false, false);
  }
  const body = new Map<string, unknown>();
  if (fields.has('targetDir')) body.set('targetDir', fields.get('targetDir'));
  body.set('file', { data, filename: fields.get('filename') });
  body.set('exclusive', !overwrite);
  const caller = client as unknown as Caller<'files.upload'>;
  const result = await caller.call('files.upload', { body: Object.fromEntries(body) } as OperationInput<'files.upload'>, call);
  if (!resultIs(result, 'data', 201)) {
    releaseResult(result);
    throw new FilestorHelperError('UNEXPECTED_RESULT', 'files.upload', true, false);
  }
  return result;
}
