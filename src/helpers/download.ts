/**
 * Download (docs/design/transfer-helpers.md section 8.1). `files.content` is
 * called with `inline: "1"`, so the server proxies the bytes. A 200 body is
 * returned as a stream whatever its Content-Type, and a 302 is returned
 * unchanged as redirect metadata: its `location` is never fetched, opened or
 * retried without `inline`, and never appears in an error. With `maxBytes`,
 * the returned stream counts bytes; the read that would exceed the cap
 * cancels the underlying body exactly once and errors the stream with
 * `DOWNLOAD_TOO_LARGE`. `readBounded` collects a stream into memory and
 * requires a cap.
 */
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationInput, OperationResult } from '../client/index.js';
import { byteLimit, callOptionKeys, callOptions, closedRecord, invalidOptions, releaseResult, resultIs } from './options.js';
import type { Caller, ClientFor } from './options.js';

export interface DownloadInput {
  readonly path: string;
}

export interface DownloadOptions extends CallOptions {
  /** Integer 0 to `Number.MAX_SAFE_INTEGER`; no default. */
  readonly maxBytes?: number;
}

const optionKeys: readonly string[] = ['maxBytes', ...callOptionKeys];
const ignore = (): undefined => undefined;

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

/** A stream over `source` that errors with `DOWNLOAD_TOO_LARGE` instead of
 * delivering the chunk that would exceed `maxBytes`. It is pulled with
 * backpressure (nothing is read before the caller pulls), and a read failure
 * of the source (a client error) passes through unchanged. */
function boundedStream(source: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const release = canceller(reader);
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (error) {
        controller.error(error);
        return;
      }
      if (step.done) {
        controller.close();
        return;
      }
      const chunk: unknown = step.value;
      if (!(chunk instanceof Uint8Array)) {
        release();
        controller.error(new FilestorHelperError('UNEXPECTED_RESULT', 'files.content', false, false));
        return;
      }
      total += chunk.byteLength;
      if (total > maxBytes) {
        release();
        controller.error(new FilestorHelperError('DOWNLOAD_TOO_LARGE', 'files.content', false, true));
        return;
      }
      controller.enqueue(chunk);
    },
    cancel() {
      release();
    },
  }, { highWaterMark: 0 });
}

/** Downloads one file: the client's 200 stream (bounded when `maxBytes` is
 * given) or its 302 redirect metadata. A client error passes through
 * unchanged. The caller's signal governs the returned body; a caller that
 * abandons the stream must cancel it. */
export async function downloadFile<M extends AuthMode>(client: ClientFor<M, 'files.content'>, input: DownloadInput,
  options?: DownloadOptions): Promise<OperationResult<'files.content'>> {
  const fields = closedRecord(input, ['path'], 'files.content', false);
  const settings = closedRecord(options, optionKeys, 'files.content', true);
  const maxBytes = byteLimit(settings, 'maxBytes', 'files.content');
  const call = callOptions(settings, 'files.content');
  const query = new Map<string, unknown>();
  if (fields.has('path')) query.set('path', fields.get('path'));
  query.set('inline', '1');
  const caller = client as unknown as Caller<'files.content'>;
  const result = await caller.call('files.content', { query: Object.fromEntries(query) } as OperationInput<'files.content'>, call);
  if (resultIs(result, 'redirect', 302)) return result;
  if (resultIs(result, 'stream', 200)) {
    if (maxBytes === undefined) return result;
    const stream = result as Extract<OperationResult<'files.content'>, { kind: 'stream' }>;
    let body: ReadableStream<Uint8Array>;
    try {
      body = boundedStream(stream.body, maxBytes);
    } catch {
      releaseResult(result);
      throw new FilestorHelperError('UNEXPECTED_RESULT', 'files.content', false, false);
    }
    return Object.freeze(stream.contentType === undefined ? { kind: 'stream', status: 200, body, headers: stream.headers } as const
      : { kind: 'stream', status: 200, body, contentType: stream.contentType, headers: stream.headers } as const);
  }
  releaseResult(result);
  throw new FilestorHelperError('UNEXPECTED_RESULT', 'files.content', false, false);
}

/** Collects a stream into memory, refusing more than `maxBytes` (an integer
 * from 0 to `Number.MAX_SAFE_INTEGER`, required). On overflow the stream is
 * cancelled once and `DOWNLOAD_TOO_LARGE` is thrown; a read failure of the
 * stream (such as a client error) passes through unchanged. */
export async function readBounded(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 0) throw invalidOptions(null);
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch {
    throw invalidOptions(null);
  }
  const release = canceller(reader);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const chunk: unknown = step.value;
    if (!(chunk instanceof Uint8Array)) {
      release();
      throw new FilestorHelperError('UNEXPECTED_RESULT', null, false, false);
    }
    total += chunk.byteLength;
    if (total > maxBytes) {
      release();
      throw new FilestorHelperError('DOWNLOAD_TOO_LARGE', null, false, true);
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
