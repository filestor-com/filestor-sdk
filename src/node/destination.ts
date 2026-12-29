/**
 * Download to a local file (docs/design/transfer-helpers.md sections 8.2 and
 * 8.3, decisions D10, D12 and D14, Appendix A.4). Every check runs before any
 * request: the destination is absolute, its parent is resolved once with
 * `realpath` and must be a directory, an existing symlink, directory or other
 * non-regular file is refused, and an existing regular file is refused unless
 * `overwrite` is set. An owner-only temporary file is then created
 * exclusively in that directory. `commit` streams a body into it with
 * backpressure and an optional byte cap, syncs and closes it, and publishes
 * it: a hard link (which fails atomically when the destination exists) for a
 * no-overwrite commit, or `rename` with `overwrite`. That publication is the
 * commit point. Every exit before it cancels the body and removes the
 * temporary file before the error is thrown; the destination is untouched.
 * After it, a best-effort directory sync is reported as `synced`. The local
 * name only ever comes from the caller, and no error carries a path.
 */
import { randomBytes } from 'node:crypto';
import { link, lstat, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { FilestorError, FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationResult } from '../client/index.js';
import { downloadFile } from '../helpers/index.js';
import type { DownloadInput } from '../helpers/index.js';
import { byteLimit, callOptionKeys, callOptions, closedRecord, invalidOptions, resultIs } from '../helpers/options.js';
import type { ClientFor } from '../helpers/options.js';
import { absoluteLocalPath, windowsPaths } from './paths.js';

/** The file handle operations the writer uses. */
export type WriterHandle = Pick<FileHandle, 'write' | 'datasync' | 'sync' | 'close'>;

/** The file-system primitives of the writer. The package binds the real
 * `node:fs/promises` and `node:crypto` functions; the internal seam exists
 * only so tests can inject primitive results (for example a file system
 * without hard links or a failing directory sync). */
export interface DestinationFileSystem {
  readonly stat: (path: string) => Promise<{ isDirectory(): boolean }>;
  readonly lstat: (path: string) => Promise<{ isFile(): boolean }>;
  readonly realpath: (path: string) => Promise<string>;
  readonly open: (path: string, flags: string, mode?: number) => Promise<WriterHandle>;
  readonly link: (existingPath: string, newPath: string) => Promise<void>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
  readonly randomBytes: (size: number) => { toString(encoding: 'hex'): string };
}

// The imported primitives themselves, with no wrapper (the boundary checker
// admits only this shape).
export const nodeFileSystem: DestinationFileSystem = Object.freeze({ link, lstat, open, randomBytes, realpath, rename, stat, unlink });

export interface ReserveOptions {
  /** Replace an existing regular file at the commit point. */
  readonly overwrite?: boolean;
}

export interface CommitOptions {
  /** Integer 0 to `Number.MAX_SAFE_INTEGER`; no default. */
  readonly maxBytes?: number;
  /** Aborts local work; the commit point is never undone. */
  readonly signal?: AbortSignal;
}

export interface CommitResult {
  /** Bytes written to the committed file. */
  readonly bytes: number;
  /** The post-commit directory sync: true when it succeeded, false when it
   * failed, and null when the platform cannot sync a directory (Windows). */
  readonly synced: boolean | null;
}

/** A reserved destination. `commit` may be called once, with the body of a
 * successful response; any failure discards the reservation. `discard`
 * removes the temporary file, is idempotent and never touches a committed
 * destination. A reservation that is neither committed nor discarded leaves
 * its temporary file behind. */
export interface Reservation {
  commit(body: ReadableStream<Uint8Array>, options?: CommitOptions): Promise<CommitResult>;
  discard(): Promise<void>;
}

type ContentResult = OperationResult<'files.content'>;
type StreamHeaders = Extract<ContentResult, { kind: 'stream' }>['headers'];

/** A download committed to the destination. */
export interface FileResult {
  readonly kind: 'file';
  readonly status: 200;
  readonly bytes: number;
  readonly synced: boolean | null;
  readonly contentType?: string;
  readonly headers: StreamHeaders;
}

export type DownloadToFileResult = FileResult | Extract<ContentResult, { kind: 'redirect' }>;

export interface DownloadToFileOptions extends CallOptions {
  readonly overwrite?: boolean;
  /** Integer 0 to `Number.MAX_SAFE_INTEGER`; no default. */
  readonly maxBytes?: number;
}

interface ReservationState {
  readonly fs: DestinationFileSystem;
  readonly directory: string;
  readonly target: string;
  readonly temporary: string;
  readonly overwrite: boolean;
  handle: WriterHandle | undefined;
  phase: 'reserved' | 'committing' | 'committed' | 'discarded';
  /** A discarded reservation whose temporary file could not be removed. */
  leftover: boolean;
}

const ignore = (): undefined => undefined;

/** The string `code` of a runtime error, or null. The error itself, which
 * carries paths, is never kept. */
function errorCode(error: unknown): string | null {
  try {
    const code: unknown = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

const helperError = (code: 'DESTINATION_EXISTS' | 'NO_REPLACE_UNAVAILABLE' | 'ABORTED' | 'DOWNLOAD_TOO_LARGE'
  | 'UNEXPECTED_RESULT' | 'INVALID_OPTIONS', operationId: 'files.content' | null, performed: boolean): FilestorHelperError =>
  new FilestorHelperError(code, operationId, false, performed);
/** `DESTINATION_INVALID` with why (FIX-64). Never the path. */
type InvalidReason = 'not-a-file-name' | 'parent-missing' | 'parent-not-directory' | 'not-regular-file';
const invalidDestination = (reason: InvalidReason, operationId: 'files.content' | null, performed: boolean): FilestorHelperError =>
  new FilestorHelperError('DESTINATION_INVALID', operationId, false, performed, null, false, null, reason);
/** Why a missing or untraversable parent is refused: a component that is a
 * file is `parent-not-directory`; a missing or looping one, `parent-missing`. */
const parentReason = (code: string | null): InvalidReason => code === 'ENOTDIR' ? 'parent-not-directory' : 'parent-missing';
const localIo = (error: unknown, operationId: 'files.content' | null, performed: boolean): FilestorHelperError =>
  new FilestorHelperError('LOCAL_IO', operationId, false, performed, errorCode(error));

/** Codes for which a path that is missing or not traversable is a refused
 * destination rather than a local I/O failure. */
const unusable = ['ENOENT', 'ENOTDIR', 'ELOOP'];
/** Codes that show a file system cannot create the hard link at all. */
const noLink = ['ENOTSUP', 'EPERM', 'EXDEV'];
/** Codes that show the platform cannot sync a directory (Windows refuses a
 * directory flush with EPERM; some POSIX file systems answer EINVAL). */
const noDirectorySync = ['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP'];

/** Closes a handle, retrying once after a failure, so a failed close never
 * drops the only reference to an open descriptor. Returns the first failure,
 * or undefined when a close succeeded. */
async function closeHandle(handle: { close(): Promise<void> }): Promise<{ error: unknown } | undefined> {
  let first: { error: unknown } | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await handle.close();
      return first;
    } catch (error) {
      first ??= { error };
    }
  }
  return first;
}

/** Removes the temporary file, retrying once. Returns the failure's code
 * holder when both attempts fail (an absent file counts as removed). */
async function removeTemporary(state: ReservationState): Promise<{ error: unknown } | undefined> {
  let last: { error: unknown } | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await state.fs.unlink(state.temporary);
      return undefined;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      last = { error };
    }
  }
  return last;
}

/** Closes the handle if it is still open (again, after a failed close) and
 * removes the temporary file. Returns the removal failure, if any, and
 * records it on the state so a later `discard()` retries the removal. */
async function cleanup(state: ReservationState): Promise<{ error: unknown } | undefined> {
  const handle = state.handle;
  state.handle = undefined;
  // The file is removed below whatever the close result.
  if (handle !== undefined) await closeHandle(handle);
  const failure = await removeTemporary(state);
  state.leftover = failure !== undefined;
  return failure;
}

/** A pre-commit error after a cleanup that could not remove the temporary
 * file. A helper error is rethrown with `temporaryRemains`. A client error
 * passes through unchanged (section 4), except inside `downloadToFile`
 * (`replaceClient`): its reservation is internal, so the caller could not
 * otherwise learn of the leftover, and the error becomes `LOCAL_IO` with
 * the client error's code as `clientCode`. */
function withLeftover(error: unknown, failure: { error: unknown } | undefined, replaceClient: boolean, performed: boolean): unknown {
  if (failure === undefined) return error;
  if (error instanceof FilestorHelperError) {
    return new FilestorHelperError(error.code, error.operationId, error.outcomeUnknown, error.performed, error.localCode, true, null, error.reason);
  }
  if (replaceClient && error instanceof FilestorError) {
    return new FilestorHelperError('LOCAL_IO', 'files.content', false, performed, errorCode(failure.error), true, error.code);
  }
  return error;
}

/** Reserves a destination with the given primitives (the internal seam). */
export async function reserveWith(fs: DestinationFileSystem, destination: string, options?: ReserveOptions,
  windows: boolean = windowsPaths): Promise<ReservationState> {
  const settings = closedRecord(options, ['overwrite'], null, true);
  const overwrite = settings.has('overwrite') ? settings.get('overwrite') : false;
  if (typeof overwrite !== 'boolean') throw invalidOptions(null);
  // Absolute only (decision D12): there is no implicit working directory.
  if (!absoluteLocalPath(destination, windows)) throw invalidOptions(null);
  const name = basename(destination);
  // A root, `.`, `..` or a trailing separator names a directory, not a file.
  if (name === '' || name === '.' || name === '..' || basename(destination + 'x') !== name + 'x') throw invalidDestination('not-a-file-name', null, false);
  let directory: string;
  try {
    directory = await fs.realpath(dirname(destination));
  } catch (error) {
    throw unusable.includes(errorCode(error) ?? '') ? invalidDestination(parentReason(errorCode(error)), null, false) : localIo(error, null, false);
  }
  let parentIsDirectory: boolean;
  try {
    parentIsDirectory = (await fs.stat(directory)).isDirectory();
  } catch (error) {
    throw unusable.includes(errorCode(error) ?? '') ? invalidDestination(parentReason(errorCode(error)), null, false) : localIo(error, null, false);
  }
  if (!parentIsDirectory) throw invalidDestination('parent-not-directory', null, false);
  const target = join(directory, name);
  let existing: { isFile(): boolean } | undefined;
  try {
    existing = await fs.lstat(target);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOTDIR') throw invalidDestination('parent-not-directory', null, false);
    if (code !== 'ENOENT') throw localIo(error, null, false);
  }
  // A symlink, directory or other non-regular file is refused in both modes.
  if (existing !== undefined && !existing.isFile()) throw invalidDestination('not-regular-file', null, false);
  if (existing !== undefined && !overwrite) throw helperError('DESTINATION_EXISTS', null, false);
  const temporary = join(directory, '.filestor-' + fs.randomBytes(16).toString('hex') + '.part');
  let handle: WriterHandle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
  } catch (error) {
    throw localIo(error, null, false);
  }
  return { fs, directory, target, temporary, overwrite, handle, phase: 'reserved', leftover: false };
}

/** Writes one chunk completely, in order. */
async function writeChunk(handle: WriterHandle, chunk: Uint8Array, operationId: 'files.content' | null): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    let written: number;
    try {
      written = (await handle.write(chunk, offset, chunk.byteLength - offset)).bytesWritten;
    } catch (error) {
      throw localIo(error, operationId, true);
    }
    if (written <= 0) throw localIo(null, operationId, true);
    offset += written;
  }
}

/** Publishes the synced temporary file: the commit point. */
async function publish(state: ReservationState, operationId: 'files.content' | null): Promise<void> {
  const { fs } = state;
  if (state.overwrite) {
    // A destination that became a symlink, directory or other special file
    // since the reservation is refused. `rename` would replace a symlink
    // itself, never its target, so this narrows the window only.
    try {
      if (!(await fs.lstat(state.target)).isFile()) throw invalidDestination('not-regular-file', operationId, true);
    } catch (error) {
      if (error instanceof FilestorHelperError) throw error;
      if (errorCode(error) !== 'ENOENT') throw localIo(error, operationId, true);
    }
    try {
      await fs.rename(state.temporary, state.target);
    } catch (error) {
      throw localIo(error, operationId, true);
    }
    return;
  }
  // No overwrite (decision D10): the link fails atomically when the
  // destination exists. There is never a check-then-rename fallback.
  try {
    await fs.link(state.temporary, state.target);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'EEXIST' && (code === null || !noLink.includes(code))) throw localIo(error, operationId, true);
    // An entry that appeared since the reservation: a regular file is
    // DESTINATION_EXISTS, a symlink, directory or special file is
    // DESTINATION_INVALID, as at the reservation.
    let regular: boolean;
    try {
      regular = (await fs.lstat(state.target)).isFile();
    } catch (missing) {
      if (code === 'EEXIST') throw helperError('DESTINATION_EXISTS', operationId, true);
      if (errorCode(missing) === 'ENOENT') throw helperError('NO_REPLACE_UNAVAILABLE', operationId, true);
      throw localIo(missing, operationId, true);
    }
    throw regular ? helperError('DESTINATION_EXISTS', operationId, true) : invalidDestination('not-regular-file', operationId, true);
  }
}

/** Best-effort directory sync after the commit point. */
async function syncDirectory(fs: DestinationFileSystem, directory: string): Promise<boolean | null> {
  let handle: WriterHandle;
  try {
    handle = await fs.open(directory, 'r');
  } catch (error) {
    return noDirectorySync.includes(errorCode(error) ?? '') ? null : false;
  }
  let synced: boolean | null;
  try {
    await handle.sync();
    synced = true;
  } catch (error) {
    synced = noDirectorySync.includes(errorCode(error) ?? '') ? null : false;
  }
  // The directory handle was only used for the sync; a failed close is
  // retried once and never changes the result.
  await closeHandle(handle);
  return synced;
}

/** Cancels a reader at most once, ignoring the outcome. */
function canceller(reader: ReadableStreamDefaultReader<Uint8Array>): () => void {
  let cancelled = false;
  return () => {
    if (cancelled) return;
    cancelled = true;
    try {
      reader.cancel().then(ignore, ignore);
    } catch {
      // A reader that cannot be cancelled has nothing left to release.
    }
  };
}

/** Cancels a body the commit refuses before reading it. */
function releaseBody(body: unknown): void {
  try {
    if (body !== null && typeof body === 'object' && typeof (body as ReadableStream<Uint8Array>).cancel === 'function') {
      (body as ReadableStream<Uint8Array>).cancel().then(ignore, ignore);
    }
  } catch {
    // A body that cannot be cancelled has nothing left to release.
  }
}

/** Streams `body` into the reservation and publishes it. Every failure
 * after a successful response carries `performed: true`. */
export async function commitWith(state: ReservationState, body: unknown, maxBytes: number | undefined, signal: AbortSignal | undefined,
  operationId: 'files.content' | null): Promise<CommitResult> {
  if (state.phase !== 'reserved') {
    releaseBody(body);
    throw helperError('INVALID_OPTIONS', operationId, true);
  }
  state.phase = 'committing';
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = (body as ReadableStream<Uint8Array>).getReader();
  } catch {
    releaseBody(body);
    state.phase = 'discarded';
    throw withLeftover(helperError('INVALID_OPTIONS', operationId, true), await cleanup(state), false, true);
  }
  const release = canceller(reader);
  // An abort cancels the reader, so a pending read settles at once.
  const onAbort = (): void => release();
  signal?.addEventListener('abort', onAbort, { once: true });
  const aborted = (): boolean => signal?.aborted === true;
  let total = 0;
  try {
    if (aborted()) throw helperError('ABORTED', operationId, true);
    for (;;) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (error) {
        // A client error (abort, timeout, transport) passes through.
        if (error instanceof FilestorError) throw error;
        throw helperError('UNEXPECTED_RESULT', operationId, true);
      }
      if (aborted()) throw helperError('ABORTED', operationId, true);
      if (step.done) break;
      const chunk: unknown = step.value;
      if (!(chunk instanceof Uint8Array)) throw helperError('UNEXPECTED_RESULT', operationId, true);
      total += chunk.byteLength;
      if (maxBytes !== undefined && total > maxBytes) throw helperError('DOWNLOAD_TOO_LARGE', operationId, true);
      const handle = state.handle;
      if (handle === undefined) throw localIo(null, operationId, true);
      await writeChunk(handle, chunk, operationId);
    }
    const handle = state.handle;
    if (handle === undefined) throw localIo(null, operationId, true);
    try {
      await handle.datasync();
    } catch (error) {
      throw localIo(error, operationId, true);
    }
    try {
      await handle.close();
    } catch (error) {
      // The handle stays recorded, so cleanup retries the close before it
      // removes the temporary file (Windows cannot remove an open file).
      throw localIo(error, operationId, true);
    }
    state.handle = undefined;
    if (aborted()) throw helperError('ABORTED', operationId, true);
    await publish(state, operationId);
    state.phase = 'committed';
  } catch (error) {
    // Before the commit point: release the body, then remove the temporary
    // file, and only then report.
    release();
    state.phase = 'discarded';
    throw withLeftover(error, await cleanup(state), operationId === 'files.content', true);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  // After the commit point the download has committed and is reported as
  // success. The linked temporary name is removed (retried once; a leftover
  // second link to the same file is acceptable).
  if (!state.overwrite) await removeTemporary(state);
  const synced = await syncDirectory(state.fs, state.directory);
  return Object.freeze({ bytes: total, synced });
}

/** Removes the reservation's temporary file unless it is committing or has
 * committed. When the removal fails (twice), it rejects with a value-free
 * `LOCAL_IO` whose `temporaryRemains` is true; a later `discard()` retries
 * the removal. */
export async function discardWith(state: ReservationState, operationId: 'files.content' | null = null, performed = false): Promise<void> {
  let failure: { error: unknown } | undefined;
  if (state.phase === 'reserved') {
    state.phase = 'discarded';
    failure = await cleanup(state);
  } else if (state.phase === 'discarded' && state.leftover) {
    failure = await removeTemporary(state);
    state.leftover = failure !== undefined;
  }
  if (failure !== undefined) throw new FilestorHelperError('LOCAL_IO', operationId, false, performed, errorCode(failure.error), true);
}

/** The public reservation over a state. */
function reservation(state: ReservationState): Reservation {
  return Object.freeze({
    async commit(body: ReadableStream<Uint8Array>, options?: CommitOptions): Promise<CommitResult> {
      let maxBytes: number | undefined;
      let signal: AbortSignal | undefined;
      try {
        const settings = closedRecord(options, ['maxBytes', 'signal'], null, true);
        maxBytes = byteLimit(settings, 'maxBytes', null);
        const value = settings.get('signal');
        if (settings.has('signal') && !(value instanceof AbortSignal)) throw invalidOptions(null);
        signal = settings.has('signal') ? value as AbortSignal : undefined;
      } catch {
        // The body comes from a successful response, so even an option
        // failure discards the reservation and reports `performed`.
        let failure: { error: unknown } | undefined;
        if (state.phase === 'reserved') {
          state.phase = 'discarded';
          failure = await cleanup(state);
        }
        releaseBody(body);
        throw withLeftover(helperError('INVALID_OPTIONS', null, true), failure, false, true);
      }
      return commitWith(state, body, maxBytes, signal, null);
    },
    discard(): Promise<void> {
      return discardWith(state);
    },
  });
}

/** Reserves `destination` (an absolute path) before any request: see the
 * module comment. Failures are value-free `FilestorHelperError`s with
 * `performed: false`. */
export async function reserveDestination(destination: string, options?: ReserveOptions): Promise<Reservation> {
  return reservation(await reserveWith(nodeFileSystem, destination, options));
}

/** Downloads with the given primitives (the internal seam). */
export async function downloadToFileWith<M extends AuthMode>(fs: DestinationFileSystem, client: ClientFor<M, 'files.content'>, input: DownloadInput,
  destination: string, options?: DownloadToFileOptions, windows: boolean = windowsPaths): Promise<DownloadToFileResult> {
  const fields = closedRecord(input, ['path'], 'files.content', false);
  const settings = closedRecord(options, ['overwrite', 'maxBytes', ...callOptionKeys], 'files.content', true);
  const overwrite = settings.has('overwrite') ? settings.get('overwrite') : false;
  if (typeof overwrite !== 'boolean') throw invalidOptions('files.content');
  const maxBytes = byteLimit(settings, 'maxBytes', 'files.content');
  const call = callOptions(settings, 'files.content');
  const signal = settings.get('signal');
  let state: ReservationState;
  try {
    state = await reserveWith(fs, destination, overwrite ? { overwrite: true } : undefined, windows);
  } catch (error) {
    // Reservation failures are reported against the download operation.
    if (error instanceof FilestorHelperError) {
      throw new FilestorHelperError(error.code, 'files.content', false, false, error.localCode, false, null, error.reason);
    }
    throw error;
  }
  let result: ContentResult;
  try {
    result = await downloadFile(client, Object.fromEntries(fields) as unknown as DownloadInput, call);
  } catch (error) {
    // The request failed: no successful response, so `performed` is false.
    let failure: { error: unknown } | undefined;
    if (state.phase === 'reserved') {
      state.phase = 'discarded';
      failure = await cleanup(state);
    }
    throw withLeftover(error, failure, true, false);
  }
  if (resultIs(result, 'redirect', 302)) {
    // A redirect writes nothing; its location is never fetched. A temporary
    // file that cannot be removed is a local failure after the response.
    await discardWith(state, 'files.content', true);
    return result as Extract<ContentResult, { kind: 'redirect' }>;
  }
  const stream = result as Extract<ContentResult, { kind: 'stream' }>;
  const written = await commitWith(state, stream.body, maxBytes, signal instanceof AbortSignal ? signal : undefined, 'files.content');
  return Object.freeze(stream.contentType === undefined
    ? { kind: 'file', status: 200, bytes: written.bytes, synced: written.synced, headers: stream.headers } as const
    : { kind: 'file', status: 200, bytes: written.bytes, synced: written.synced, contentType: stream.contentType, headers: stream.headers } as const);
}

/** Downloads `files.content` (with `inline=1`) to `destination`, an absolute
 * path: reservation, then the request, then commit or discard. A 302 writes
 * nothing and is returned as metadata. Client errors pass through unchanged
 * after the temporary file is removed; if it cannot be removed, the error
 * is `LOCAL_IO` with `temporaryRemains` and the client error's `clientCode`. */
export async function downloadToFile<M extends AuthMode>(client: ClientFor<M, 'files.content'>, input: DownloadInput, destination: string,
  options?: DownloadToFileOptions): Promise<DownloadToFileResult> {
  return downloadToFileWith(nodeFileSystem, client, input, destination, options);
}
