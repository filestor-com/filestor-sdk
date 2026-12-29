/**
 * The streamed multipart encoder (docs/design/typed-client.md section 5.7,
 * decisions D8–D12 and Appendix A.7). `prepare` returns a frozen plan; the
 * transport opens it here for one attempt, at dispatch, and receives the
 * Content-Type with a fresh random boundary, the exact Content-Length, a
 * pull-based body stream and `release`.
 *
 * The wire format is RFC 7578 with the part layout of Node's `FormData`
 * encoder. Names come from the contract; filenames and text values are
 * written as UTF-8 without escaping, which is lossless because the snapshot
 * and `prepare` refuse every character `FormData` would escape or normalize.
 *
 * The body has `highWaterMark: 0`: each pull enqueues one in-memory segment
 * or passes on exactly one chunk read from the canonical Blob's intrinsic
 * stream, so the encoder holds at most one source chunk. Every file part is
 * counted against its intrinsic size; a chunk beyond it, a short source, a
 * chunk that is not a `Uint8Array` or a read failure errors the body with a
 * value-free sentinel before any excess byte is enqueued, so the body never
 * differs from the declared Content-Length. Every source read and
 * cancellation happens inside the encoder and has a rejection handler.
 * `release` cancels the source reader once and makes later pulls inert.
 */
import { FilestorValidationError } from './errors.js';
import { blobStream } from './snapshot.js';

/** A non-binary field, already converted to its text value. */
export interface MultipartTextPart {
  readonly kind: 'text';
  readonly name: string;
  readonly text: string;
}

/** A binary field: the canonical native Blob from the snapshot, its explicit
 * filename, and the Blob's intrinsic type and size. */
export interface MultipartFilePart {
  readonly kind: 'file';
  readonly name: string;
  readonly blob: Blob;
  readonly filename: string;
  readonly type: string;
  readonly size: number;
}

export type MultipartPart = MultipartTextPart | MultipartFilePart;

/** The frozen multipart plan `prepare` returns: the parts in body-property
 * order. It holds no randomness, stream or reader. */
export interface MultipartPlan {
  readonly kind: 'multipart';
  readonly parts: readonly MultipartPart[];
}

/** The per-attempt boundary draw and source opener. The client always uses
 * `systemMultipartSources`; tests inject others through the transport seam. */
export interface MultipartSources {
  readonly boundary: () => string;
  readonly stream: (blob: Blob) => ReadableStream<Uint8Array>;
}

/** One attempt's encoded body. */
export interface OpenedMultipart {
  readonly contentType: string;
  /** The exact body length in bytes, a safe integer. */
  readonly contentLength: number;
  readonly body: ReadableStream<Uint8Array>;
  /** Cancels the source reader once and makes later pulls inert. Idempotent. */
  readonly release: () => void;
  /** Whether the body was errored because its source failed. */
  readonly sourceFailed: () => boolean;
}

type Segment = { readonly kind: 'bytes'; readonly bytes: Uint8Array } | { readonly kind: 'file'; readonly part: MultipartFilePart };

const boundaryPrefix = '----FilestorFormBoundary';
// The first draw and at most four redraws; a fifth collision fails closed.
const maxDraws = 5;
const maxSafeLength = 9_007_199_254_740_991;
// The internal reason a failed source errors the body with. It carries no
// value of the source error.
const sourceFailure = Object.freeze({ multipartSource: 'failed' });
const ignore = (): undefined => undefined;

/** `----FilestorFormBoundary` and 32 lowercase hex characters: 128 bits from
 * the CSPRNG, 56 characters in all. */
function drawBoundary(): string {
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  let hex = '';
  for (const byte of random) hex += (byte < 16 ? '0' : '') + byte.toString(16);
  return boundaryPrefix + hex;
}

export const systemMultipartSources: MultipartSources = Object.freeze({ boundary: drawBoundary, stream: blobStream });

const invalid = (operationId: string, keyword: string): never => {
  throw new FilestorValidationError(operationId, [{ location: 'body', pointer: '', keyword }]);
};

/** The in-memory strings a boundary must not occur in: every name, text
 * value, filename and file type. Each sits between delimiters outside the
 * boundary alphabet, so checking them one by one is exact for the headers
 * and text segments they are written into. */
function memoryStrings(parts: readonly MultipartPart[]): string[] {
  const strings: string[] = [];
  for (const part of parts) {
    if (part.kind === 'text') strings.push(part.name, part.text);
    else strings.push(part.name, part.filename, part.type);
  }
  return strings;
}

/** A fresh boundary that occurs in no in-memory string. File content is not
 * scanned: it is fixed at the snapshot, before the boundary exists. */
function chooseBoundary(operationId: string, parts: readonly MultipartPart[], sources: MultipartSources): string {
  const strings = memoryStrings(parts);
  for (let draw = 0; draw < maxDraws; draw += 1) {
    const boundary = sources.boundary();
    if (!strings.some((text) => text.includes(boundary))) return boundary;
  }
  return invalid(operationId, 'multipart-boundary');
}

function partHeader(boundary: string, part: MultipartPart): string {
  const disposition = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`;
  if (part.kind === 'text') return disposition + '\r\n\r\n';
  const type = part.type === '' ? 'application/octet-stream' : part.type;
  return `${disposition}; filename="${part.filename}"\r\nContent-Type: ${type}\r\n\r\n`;
}

/** Opens a plan as one attempt's streamed body. Throws `INVALID_INPUT`
 * (keyword `multipart-boundary`) before dispatch when five draws collide. */
export function openMultipart(operationId: string, plan: MultipartPlan, sources: MultipartSources = systemMultipartSources): OpenedMultipart {
  const boundary = chooseBoundary(operationId, plan.parts, sources);
  const encoder = new TextEncoder();
  const queue: Segment[] = [];
  let length = 0;
  const text = (value: string): void => {
    const bytes = encoder.encode(value);
    queue.push({ kind: 'bytes', bytes });
    length += bytes.byteLength;
  };
  for (const part of plan.parts) {
    if (part.kind === 'text') {
      text(partHeader(boundary, part) + part.text + '\r\n');
    } else {
      text(partHeader(boundary, part));
      queue.push({ kind: 'file', part });
      length += part.size;
      text('\r\n');
    }
  }
  text(`--${boundary}--\r\n`);
  if (!Number.isInteger(length) || length > maxSafeLength) invalid(operationId, 'multipart-length');

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let file: MultipartFilePart | undefined;
  let sent = 0;
  let released = false;
  let failed = false;
  const cancelSource = (): void => {
    const current = reader;
    reader = undefined;
    if (current === undefined) return;
    try {
      current.cancel().catch(ignore);
    } catch {
      // A reader that cannot be cancelled holds nothing more to release.
    }
  };
  const release = (): void => {
    if (released) return;
    released = true;
    cancelSource();
  };
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    failed = true;
    cancelSource();
    controller.error(sourceFailure);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (released || failed) return;
        if (file === undefined) {
          const next = queue.shift();
          if (next === undefined) {
            controller.close();
            return;
          }
          if (next.kind === 'bytes') {
            controller.enqueue(next.bytes);
            return;
          }
          file = next.part;
          sent = 0;
        }
        const part = file;
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          reader ??= sources.stream(part.blob).getReader();
          chunk = await reader.read();
        } catch {
          if (!released) fail(controller);
          return;
        }
        // A release while the read was pending makes this pull inert.
        if (released) return;
        if (chunk.done) {
          // A source that ends short of its intrinsic size failed.
          if (sent !== part.size) {
            fail(controller);
            return;
          }
          reader = undefined;
          file = undefined;
          continue;
        }
        const value: unknown = chunk.value;
        // A byte beyond the intrinsic size is never enqueued.
        if (!(value instanceof Uint8Array) || value.byteLength > part.size - sent) {
          fail(controller);
          return;
        }
        sent += value.byteLength;
        if (value.byteLength === 0) continue;
        // Passed on unchanged: no copy or re-chunking.
        controller.enqueue(value);
        return;
      }
    },
    cancel() {
      release();
    },
  }, { highWaterMark: 0 });
  return Object.freeze({
    contentType: 'multipart/form-data; boundary=' + boundary,
    contentLength: length,
    body,
    release,
    sourceFailed: () => failed,
  });
}
