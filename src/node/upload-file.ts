/**
 * Upload from a local file (docs/design/transfer-helpers.md section 7.2,
 * decision D12, Appendix A.3). The source path must be absolute. Its
 * metadata is checked before anything is read, following a symlink: it must
 * be a regular file within `maxBytes`. That check is required because
 * `fs.openAsBlob` returns a Blob for a directory or a FIFO without error. The
 * file-backed Blob reads the file on demand, so the file is never buffered.
 * A second `stat` after `openAsBlob` must match the first (device, inode,
 * size and modification time) and the Blob size, or the upload is refused
 * with `SOURCE_CHANGED` before dispatch, and a read-only open and close of
 * the source proves it readable. `uploadBlob` then sends it, with the
 * filename defaulting to the unnormalized platform basename. Nothing is
 * checked after dispatch: a client error passes through unchanged.
 */
import { openAsBlob } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationResult } from '../client/index.js';
import { uploadBlob } from '../helpers/index.js';
import type { UploadBlobInput } from '../helpers/index.js';
import { byteLimit, callOptionKeys, callOptions, closedRecord, invalidOptions } from '../helpers/options.js';
import type { ClientFor } from '../helpers/options.js';
import { absoluteLocalPath, windowsPaths } from './paths.js';

export interface UploadFileInput {
  /** An absolute path to a regular file, or a symlink to one. */
  readonly sourcePath: string;
  readonly targetDir: string;
  /** The stored name; defaults to the basename of `sourcePath`, unnormalized. */
  readonly filename?: string;
  /** Send `exclusive: false` and let the server replace an existing object. */
  readonly overwrite?: boolean;
  /** Integer 0 to `Number.MAX_SAFE_INTEGER`; no default. */
  readonly maxBytes?: number;
}

/** The identity fields compared between the two metadata reads. */
export interface SourceStats {
  isFile(): boolean;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

/** The file-system primitives of the upload. The package binds the real
 * functions; the internal seam exists only so tests can change the file
 * between the checks. */
export interface SourceFileSystem {
  readonly stat: (path: string, options: { bigint: true }) => Promise<SourceStats>;
  readonly openAsBlob: (path: string) => Promise<Blob>;
  readonly open: (path: string, flags: string) => Promise<{ close(): Promise<void> }>;
}

// The imported primitives themselves, with no wrapper (the boundary checker
// admits only this shape).
export const nodeSourceFileSystem: SourceFileSystem = Object.freeze({ open, openAsBlob, stat });

const inputKeys: readonly string[] = ['sourcePath', 'targetDir', 'filename', 'overwrite', 'maxBytes'];

function errorCode(error: unknown): string | null {
  try {
    const code: unknown = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

const refused = (code: 'SOURCE_CHANGED' | 'SOURCE_TOO_LARGE', operationId: SourceOperationId): FilestorHelperError =>
  new FilestorHelperError(code, operationId, false, false);
/** `SOURCE_NOT_FILE` with why (FIX-64): nothing at the path, or something
 * that is not a regular file. Never the path. */
const notFile = (reason: 'missing' | 'not-regular-file', operationId: SourceOperationId): FilestorHelperError =>
  new FilestorHelperError('SOURCE_NOT_FILE', operationId, false, false, null, false, null, reason);
/** A missing, untraversable or looping source path is `missing`. */
const absent = ['ENOENT', 'ENOTDIR', 'ELOOP'];
const vanished = [...absent, 'ERR_INVALID_ARG_VALUE'];

/** The upload operations that read a local source file. */
export type SourceOperationId = 'files.upload' | 'boardAssets.upload';

/**
 * Opens the regular file at the absolute `sourcePath` as a file-backed Blob
 * after the metadata, identity and readability checks (steps 1 to 4 of
 * transfer-helpers section 7.2), each refused before dispatch with a helper
 * error naming `operationId`. Shared by `uploadFile` and
 * `uploadBoardImageFile` (board-image-upload.md section 3.2).
 */
export async function openSource(fs: SourceFileSystem, sourcePath: string, maxBytes: number | undefined,
  operationId: SourceOperationId): Promise<Blob> {
  let first: SourceStats;
  try {
    first = await fs.stat(sourcePath, { bigint: true });
  } catch (error) {
    if (absent.includes(errorCode(error) ?? '')) throw notFile('missing', operationId);
    throw new FilestorHelperError('LOCAL_IO', operationId, false, false, errorCode(error));
  }
  if (!first.isFile()) throw notFile('not-regular-file', operationId);
  if (maxBytes !== undefined && first.size > BigInt(maxBytes)) throw refused('SOURCE_TOO_LARGE', operationId);
  let blob: Blob;
  try {
    blob = await fs.openAsBlob(sourcePath);
  } catch (error) {
    // Node reports a file it cannot open as a blob with ERR_INVALID_ARG_VALUE;
    // the path was a regular file a moment earlier.
    if (vanished.includes(errorCode(error) ?? '')) throw refused('SOURCE_CHANGED', operationId);
    throw new FilestorHelperError('LOCAL_IO', operationId, false, false, errorCode(error));
  }
  let second: SourceStats;
  try {
    second = await fs.stat(sourcePath, { bigint: true });
  } catch {
    throw refused('SOURCE_CHANGED', operationId);
  }
  if (!second.isFile() || second.dev !== first.dev || second.ino !== first.ino || second.size !== first.size || second.mtimeNs !== first.mtimeNs
    || BigInt(blob.size) !== first.size) throw refused('SOURCE_CHANGED', operationId);
  // A file-backed Blob opens lazily, so an unreadable file (for example one
  // without read permission) would otherwise fail only inside fetch, where
  // Node 24 neither rejects nor completes the request. Opening the source
  // read-only and closing it at once proves it is readable before dispatch,
  // whatever its size (an empty Blob is never read).
  let probe: { close(): Promise<void> };
  try {
    probe = await fs.open(sourcePath, 'r');
  } catch (error) {
    throw new FilestorHelperError('LOCAL_IO', operationId, false, false, errorCode(error));
  }
  try {
    await probe.close();
  } catch (error) {
    // Retry once, so a failed close never drops the only reference to an
    // open descriptor; the probe still reports the first failure.
    try {
      await probe.close();
    } catch {
      // The first failure is reported below.
    }
    throw new FilestorHelperError('LOCAL_IO', operationId, false, false, errorCode(error));
  }
  return blob;
}

/** Uploads with the given primitives (the internal seam). */
export async function uploadFileWith<M extends AuthMode>(fs: SourceFileSystem, client: ClientFor<M, 'files.upload'>, input: UploadFileInput,
  options?: CallOptions, windows: boolean = windowsPaths): Promise<OperationResult<'files.upload'>> {
  const fields = closedRecord(input, inputKeys, 'files.upload', false);
  const call = callOptions(closedRecord(options, callOptionKeys, 'files.upload', true), 'files.upload');
  const sourcePath = fields.get('sourcePath');
  // Absolute only (decision D12): there is no implicit working directory.
  if (!absoluteLocalPath(sourcePath, windows)) throw invalidOptions('files.upload');
  const overwrite = fields.has('overwrite') ? fields.get('overwrite') : false;
  if (typeof overwrite !== 'boolean') throw invalidOptions('files.upload');
  const maxBytes = byteLimit(fields, 'maxBytes', 'files.upload');
  const blob = await openSource(fs, sourcePath, maxBytes, 'files.upload');
  const upload = new Map<string, unknown>();
  if (fields.has('targetDir')) upload.set('targetDir', fields.get('targetDir'));
  upload.set('filename', fields.has('filename') ? fields.get('filename') : basename(sourcePath));
  upload.set('data', blob);
  if (overwrite) upload.set('overwrite', true);
  return uploadBlob(client, Object.fromEntries(upload) as unknown as UploadBlobInput, call);
}

/** Uploads the regular file at `sourcePath` (an absolute path) into
 * `targetDir` through a file-backed Blob. Refusals happen before dispatch;
 * `files.upload` is not retry-safe and is never replayed. */
export async function uploadFile<M extends AuthMode>(client: ClientFor<M, 'files.upload'>, input: UploadFileInput,
  options?: CallOptions): Promise<OperationResult<'files.upload'>> {
  return uploadFileWith(nodeSourceFileSystem, client, input, options);
}
