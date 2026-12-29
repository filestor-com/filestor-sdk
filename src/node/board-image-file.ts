/**
 * Board image upload from a local file (docs/design/board-image-upload.md
 * section 3.2). The source path must be absolute, and it gets the same
 * checks as `uploadFile` before anything is sent: a regular file within
 * `maxBytes`, unchanged between two metadata reads, and readable. The helper
 * then reads the file-backed Blob once, as a stream, to compute its
 * SHA-256 and recognize its leading bytes as PNG, JPEG or WebP, so the
 * digest and the part's Content-Type describe exactly the bytes the Blob
 * sends. A file that changes afterwards fails the Blob's own read during the
 * upload. `uploadBoardImage` then sends it with the caller's
 * `Idempotency-Key`; the helper never generates, reuses or retries a key.
 * The file is never buffered and nothing is checked after dispatch.
 */
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationResult } from '../client/index.js';
import { uploadBoardImage } from '../helpers/index.js';
import type { UploadBoardImageInput } from '../helpers/index.js';
import { byteLimit, callOptionKeys, callOptions, closedRecord, invalidOptions } from '../helpers/options.js';
import type { ClientFor } from '../helpers/options.js';
import { absoluteLocalPath, windowsPaths } from './paths.js';
import { nodeSourceFileSystem, openSource } from './upload-file.js';
import type { SourceFileSystem } from './upload-file.js';

export interface UploadBoardImageFileInput {
  /** An absolute path to a regular file, or a symlink to one. */
  readonly sourcePath: string;
  readonly boardId: string;
  readonly issueId: string;
  /** A UUID the caller generated once for this upload. */
  readonly idempotencyKey: string;
  /** The part's filename; defaults to the basename of `sourcePath`, unnormalized. */
  readonly filename?: string;
  /** Integer 0 to `Number.MAX_SAFE_INTEGER`; no default. */
  readonly maxBytes?: number;
}

/** The digest primitive (the boundary checker admits only this shape). */
export const nodeImageDigest = Object.freeze({ createHash });

const inputKeys: readonly string[] = ['sourcePath', 'boardId', 'issueId', 'idempotencyKey', 'filename', 'maxBytes'];
const operationId = 'boardAssets.upload';
/** The leading bytes needed to recognize the three admitted formats. */
const headLength = 12;
const ignore = (): undefined => undefined;

/** The image media type its leading bytes (as lowercase hex) name, or ''
 * when they name none of PNG, JPEG or WebP. The server decides the format
 * from the full bytes; an unrecognized file is sent untyped and refused there. */
function mediaType(head: string): string {
  if (head.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (head.startsWith('ffd8ff')) return 'image/jpeg';
  // "RIFF", a four-byte size, then "WEBP".
  if (head.startsWith('52494646') && head.slice(16, 24) === '57454250') return 'image/webp';
  return '';
}

/** Uploads with the given primitives (the internal seam). */
export async function uploadBoardImageFileWith<M extends AuthMode>(fs: SourceFileSystem, client: ClientFor<M, 'boardAssets.upload'>,
  input: UploadBoardImageFileInput, options?: CallOptions, windows: boolean = windowsPaths): Promise<OperationResult<'boardAssets.upload'>> {
  const fields = closedRecord(input, inputKeys, operationId, false);
  const call = callOptions(closedRecord(options, callOptionKeys, operationId, true), operationId);
  const sourcePath = fields.get('sourcePath');
  // Absolute only (transfer decision D12): there is no implicit working directory.
  if (!absoluteLocalPath(sourcePath, windows)) throw invalidOptions(operationId);
  const maxBytes = byteLimit(fields, 'maxBytes', operationId);
  const blob = await openSource(fs, sourcePath, maxBytes, operationId);
  const hash = nodeImageDigest.createHash('sha256');
  let head = '';
  const reader = blob.stream().getReader();
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      if (call.signal?.aborted === true) throw new FilestorHelperError('ABORTED', operationId, false, false);
      const chunk = read.value;
      for (const byte of chunk) {
        if (head.length >= headLength * 2) break;
        head += byte.toString(16).padStart(2, '0');
      }
      hash.update(chunk);
    }
  } catch (error) {
    await reader.cancel().then(ignore, ignore);
    if (error instanceof FilestorHelperError) throw error;
    // The Blob refuses a read once its file has changed since it was opened.
    throw new FilestorHelperError('SOURCE_CHANGED', operationId, false, false);
  }
  if (call.signal?.aborted === true) throw new FilestorHelperError('ABORTED', operationId, false, false);
  // Only the given fields pass on, so a missing one is the client's validation error.
  const upload = new Map<string, unknown>();
  for (const name of ['boardId', 'issueId', 'idempotencyKey']) if (fields.has(name)) upload.set(name, fields.get(name));
  upload.set('sha256', hash.digest('hex'));
  upload.set('filename', fields.has('filename') ? fields.get('filename') : basename(sourcePath));
  // A slice keeps the file-backed source and only sets the part's type.
  upload.set('data', blob.slice(0, blob.size, mediaType(head)));
  return uploadBoardImage(client, Object.fromEntries(upload) as unknown as UploadBoardImageInput, call);
}

/** Uploads the image file at `sourcePath` (an absolute path) to a Board
 * issue. Refusals happen before dispatch; `boardAssets.upload` is not
 * retry-safe and is never replayed. */
export async function uploadBoardImageFile<M extends AuthMode>(client: ClientFor<M, 'boardAssets.upload'>, input: UploadBoardImageFileInput,
  options?: CallOptions): Promise<OperationResult<'boardAssets.upload'>> {
  return uploadBoardImageFileWith(nodeSourceFileSystem, client, input, options);
}
