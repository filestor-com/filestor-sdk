/**
 * Board image upload from a Blob (docs/design/board-image-upload.md section
 * 3.1). One `boardAssets.upload` call with the caller's `Idempotency-Key`
 * and `Board-Image-Sha256`, and one `file` part whose type is the Blob's own
 * type. The client applies the FilePart rules and validates both headers
 * against the contract (a UUID key, a 64-digit hex digest); the helper does
 * not repeat them, never generates a key and never computes the digest. An
 * optional `maxBytes` refuses a larger Blob, by its intrinsic size, before
 * dispatch. `boardAssets.upload` is not retry-safe: a `retry` option has no
 * effect, and nothing is replayed. A lost response may be repeated by the
 * caller with the same key, which the server answers from its receipt.
 */
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationInput, OperationResult } from '../client/index.js';
import { byteLimit, callOptionKeys, callOptions, closedRecord, intrinsicBlobSize, releaseResult, resultIs } from './options.js';
import type { Caller, ClientFor } from './options.js';

export interface UploadBoardImageInput {
  readonly boardId: string;
  readonly issueId: string;
  /** A UUID the caller generated once for this upload. */
  readonly idempotencyKey: string;
  /** The image's hex SHA-256, as the server verifies it against the bytes. */
  readonly sha256: string;
  /** The part's filename, recorded as the image's original name. */
  readonly filename: string;
  /** The image; its `type` is the part's Content-Type. */
  readonly data: Blob;
  /** Integer 0 to `Number.MAX_SAFE_INTEGER`; no default. */
  readonly maxBytes?: number;
}

const inputKeys: readonly string[] = ['boardId', 'issueId', 'idempotencyKey', 'sha256', 'filename', 'data', 'maxBytes'];

/** Uploads one image to a Board issue and returns the client's 201 result.
 * A client error passes through unchanged, with `outcomeUnknown` true after
 * dispatch except for a reviewed pre-effect refusal (typed-client 2.5). */
export async function uploadBoardImage<M extends AuthMode>(client: ClientFor<M, 'boardAssets.upload'>, input: UploadBoardImageInput,
  options?: CallOptions): Promise<OperationResult<'boardAssets.upload'>> {
  const fields = closedRecord(input, inputKeys, 'boardAssets.upload', false);
  const maxBytes = byteLimit(fields, 'maxBytes', 'boardAssets.upload');
  const call = callOptions(closedRecord(options, callOptionKeys, 'boardAssets.upload', true), 'boardAssets.upload');
  const data = fields.get('data');
  if (maxBytes !== undefined) {
    // A value that is not a genuine Blob has no intrinsic size; the client
    // refuses it before dispatch.
    const size = intrinsicBlobSize(data);
    if (size !== undefined && size > maxBytes) throw new FilestorHelperError('SOURCE_TOO_LARGE', 'boardAssets.upload', false, false);
  }
  const request = {
    path: { boardId: fields.get('boardId'), issueId: fields.get('issueId') },
    headers: { 'Idempotency-Key': fields.get('idempotencyKey'), 'Board-Image-Sha256': fields.get('sha256') },
    body: { file: { data, filename: fields.get('filename') } },
  };
  const caller = client as unknown as Caller<'boardAssets.upload'>;
  const result = await caller.call('boardAssets.upload', request as OperationInput<'boardAssets.upload'>, call);
  if (!resultIs(result, 'data', 201)) {
    releaseResult(result);
    throw new FilestorHelperError('UNEXPECTED_RESULT', 'boardAssets.upload', true, false);
  }
  return result;
}
