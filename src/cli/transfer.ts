/**
 * Pure orchestration of the file commands `filestor upload`, `filestor
 * download` and `filestor list` (docs/design/transfer-helpers.md section
 * 10; docs/design/cli-execution.md sections 4.2, 5 and 7). They are thin
 * adapters: each parses argv, applies the CLI admission order and
 * safeguards unchanged for its one fixed catalog operation, resolves a
 * local path argument through the composition root's resolver, calls the
 * SDK helper and maps the result. They reimplement no transfer, pagination,
 * no-replace or authorization logic, and they reach the server only through
 * the helpers over the client the root created.
 *
 * - `upload` runs `uploadFile` from `@filestor/sdk/node` (a port), with
 *   `--confirm` required for the `write` risk; `--overwrite` sends
 *   `exclusive:false`.
 * - `download` reserves the optional capture file (step 11) and runs
 *   `downloadToFile` from `@filestor/sdk/node` (a port), which reserves the
 *   destination before dispatch (step 12). A 302 writes nothing and reports
 *   `written:false` with exit 0; its sensitive `Location` reaches only the
 *   capture file (decision D13).
 * - `list` consumes `directoryPages` from `@filestor/sdk/helpers`, projects
 *   each page with the shared `projectResult` (the two runtime values this
 *   module imports from it), and prints one envelope with the flattened
 *   entries, the page count, the last `nextCursor` and `complete`. A page
 *   bound is `complete:false` with exit 0 (D13).
 *
 * - `board upload-image` runs `uploadBoardImageFile` from
 *   `@filestor/sdk/node` (a port), which hashes the file and sends it with
 *   the caller's `--idempotency-key`, with `--confirm` required for the
 *   `write` risk (docs/design/board-image-upload.md section 4).
 *
 * No I/O of its own: everything comes through the ports.
 */
import { directoryPages, projectResult } from '@filestor/sdk/helpers';
import type { ClientFor, DirectoryOptions, DirectoryQuery, OmittedPointer } from '@filestor/sdk/helpers';
import { admit, retryRefusal, retrySafe, sentMode } from './admission.js';
import { parseBoardImage, parseDownload, parseList, parseUpload } from './args.js';
import {
  clientFailure, commitCapture, encoder, internal, limits, performedFailure, prepare, present, refused, release, reserveCapture, success, unwritten,
  usageFailure, written,
} from './run.js';
import type {
  BoardImageInputShape, CallOptionsShape, CallOutcome, CallPorts, CaptureReceipt, CaptureReservation, DownloadOptionsShape, UploadInputShape,
} from './run.js';

type Dictionary = Readonly<Record<string, unknown>>;

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The one catalog operation of each command. */
export const transferOperations = { upload: 'files.upload', download: 'files.content', list: 'files.listPage', boardImage: 'boardAssets.upload' } as const;

/**
 * Runs `filestor upload --file <local> --target-dir <dir> [--name
 * <filename>] [--overwrite] --confirm [--timeout-ms <n>]`. Never throws.
 * Every local check of the source (absolute path, regular file, identity,
 * readability) runs inside the helper before dispatch, and `files.upload`
 * is dispatched at most once.
 */
export async function runUpload(argv: readonly string[], ports: CallPorts): Promise<CallOutcome> {
  const id = transferOperations.upload;
  let operationId: string | null = null;
  try {
    const parsed = parseUpload(argv);
    if (!parsed.ok) return usageFailure(argv, parsed);
    const args = parsed.value;
    const prepared = prepare(id, ports);
    if (!prepared.ok) return prepared.outcome;
    const { operation, config, client } = prepared;
    operationId = id;
    const blocked = admit(id, operation, config, { confirm: args.confirm, capture: false, output: false, transfer: true }, ports.capture !== undefined);
    if (blocked !== undefined) return refused(blocked, id);
    const input: UploadInputShape = {
      sourcePath: ports.transfer.localPath(args.file), targetDir: args.targetDir,
      ...(args.name === undefined ? {} : { filename: args.name }), ...(args.overwrite ? { overwrite: true } as const : {}),
    };
    const options: CallOptionsShape = {
      signal: ports.signal,
      ...(config.contextRevision === undefined ? {} : { contextRevision: config.contextRevision }),
      ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    };
    let result: unknown;
    try {
      result = await ports.transfer.uploadFile(client, input, options);
    } catch (error) {
      return clientFailure(error, id, config.tokenConfigured, true);
    }
    const presented = present(id, operation, undefined, result);
    if (presented === undefined) {
      await release(result);
      return performedFailure('INTERNAL', id);
    }
    return success(id, sentMode(operation, config.mode), presented, null);
  } catch {
    // files.upload is not retry-safe: an unclassified failure may follow dispatch.
    return internal(operationId, operationId !== null);
  }
}

/**
 * Runs `filestor board upload-image <boardId> <issueId> --file <local>
 * --idempotency-key <uuid> [--name <filename>] --confirm [--timeout-ms <n>]`.
 * Never throws. Admission is `call`'s for `boardAssets.upload`, with the
 * transfer flag that only this command and `upload` set. Every local check
 * of the source and its digest run inside the helper before dispatch, and
 * `boardAssets.upload` is dispatched at most once: the CLI never generates
 * or reuses a key, so repeating a lost upload means repeating the command
 * with the same key.
 */
export async function runBoardImage(argv: readonly string[], ports: CallPorts): Promise<CallOutcome> {
  const id = transferOperations.boardImage;
  let operationId: string | null = null;
  try {
    const parsed = parseBoardImage(argv);
    if (!parsed.ok) return usageFailure(argv, parsed);
    const args = parsed.value;
    const prepared = prepare(id, ports);
    if (!prepared.ok) return prepared.outcome;
    const { operation, config, client } = prepared;
    operationId = id;
    const blocked = admit(id, operation, config, { confirm: args.confirm, capture: false, output: false, transfer: true }, ports.capture !== undefined);
    if (blocked !== undefined) return refused(blocked, id);
    const input: BoardImageInputShape = {
      sourcePath: ports.transfer.localPath(args.file), boardId: args.boardId, issueId: args.issueId, idempotencyKey: args.idempotencyKey,
      ...(args.name === undefined ? {} : { filename: args.name }),
    };
    const options: CallOptionsShape = {
      signal: ports.signal,
      ...(config.contextRevision === undefined ? {} : { contextRevision: config.contextRevision }),
      ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    };
    let result: unknown;
    try {
      result = await ports.transfer.uploadBoardImageFile(client, input, options);
    } catch (error) {
      return clientFailure(error, id, config.tokenConfigured, true);
    }
    const presented = present(id, operation, undefined, result);
    if (presented === undefined) {
      await release(result);
      return performedFailure('INTERNAL', id);
    }
    return success(id, sentMode(operation, config.mode), presented, null);
  } catch {
    // boardAssets.upload is not retry-safe: an unclassified failure may follow dispatch.
    return internal(operationId, operationId !== null);
  }
}

/**
 * Runs `filestor download --path <path> --output <local> [--overwrite]
 * [--max-bytes <n>] [--capture] [--retry] [--timeout-ms <n>]`. Never
 * throws. The destination is reserved before dispatch and committed
 * atomically; the envelope reports `{kind:"file", status, contentType,
 * bytes}` and never the path. A 302 writes nothing (`written:false`, exit
 * 0); with `--capture` its full result, including `Location`, goes to the
 * capture file. A stream is never captured.
 */
export async function runDownload(argv: readonly string[], ports: CallPorts): Promise<CallOutcome> {
  const id = transferOperations.download;
  let operationId: string | null = null;
  let reservation: CaptureReservation | undefined;
  let committed = false;
  try {
    const parsed = parseDownload(argv);
    if (!parsed.ok) return usageFailure(argv, parsed);
    const args = parsed.value;
    const prepared = prepare(id, ports);
    if (!prepared.ok) return prepared.outcome;
    const { operation, config, client } = prepared;
    operationId = id;
    const blocked = admit(id, operation, config, { confirm: false, capture: args.capture, output: true, transfer: false }, ports.capture !== undefined)
      ?? retryRefusal(operation, args.retry);
    if (blocked !== undefined) return refused(blocked, id);
    if (args.capture) {
      const reserved = await reserveCapture(id, config, ports);
      if (!reserved.ok) return reserved.outcome;
      reservation = reserved.reservation;
    }
    const options: DownloadOptionsShape = {
      signal: ports.signal,
      ...(config.contextRevision === undefined ? {} : { contextRevision: config.contextRevision }),
      ...(args.overwrite ? { overwrite: true } as const : {}),
      ...(args.maxBytes === undefined ? {} : { maxBytes: args.maxBytes }),
      ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
      ...(args.retry ? { retry: {} } : {}),
    };
    let result: unknown;
    try {
      result = await ports.transfer.downloadToFile(client, { path: args.path }, ports.transfer.localPath(args.output), options);
    } catch (error) {
      return clientFailure(error, id, config.tokenConfigured, !retrySafe(operation));
    }
    if (record(result) && result.kind === 'file') {
      const view = written('file', result, result.bytes);
      return view === undefined ? performedFailure('INTERNAL', id) : success(id, sentMode(operation, config.mode), view, null);
    }
    const presented = present(id, operation, undefined, result);
    if (presented === undefined) return performedFailure('INTERNAL', id);
    let receipt: CaptureReceipt | null = null;
    if (reservation !== undefined) {
      const captured = await commitCapture(reservation, id, operation, result);
      if (!captured.ok) return captured.outcome;
      committed = true;
      receipt = captured.receipt;
    }
    return success(id, sentMode(operation, config.mode), unwritten(presented), receipt);
  } catch {
    return internal(operationId, false);
  } finally {
    if (reservation !== undefined && !committed) await reservation.discard();
  }
}

/** One page's entries and cursor through the schema-driven projection of a
 * `files.listPage` 200 body, or undefined when the projection removed the
 * entries array or the cursor (the caller fails closed). */
function projectedPage(operation: Dictionary, entries: unknown, nextCursor: unknown)
  : { readonly entries: readonly unknown[]; readonly nextCursor: unknown; readonly omitted: readonly OmittedPointer[] } | undefined {
  const projection = projectResult(operation, { kind: 'data', status: 200, data: { entries, nextCursor }, headers: {} });
  const data = projection.view.data;
  if (!record(data) || !Array.isArray(data.entries) || !Object.hasOwn(data, 'nextCursor')) return undefined;
  return { entries: data.entries, nextCursor: data.nextCursor, omitted: projection.omitted };
}

/**
 * Runs `filestor list --path <dir> [--sort <s>] [--order <o>] [--page-size
 * <n>] [--max-pages <n>] [--cursor <c>] [--retry] [--timeout-ms <n>]`. Never
 * throws. Pages are pulled one at a time; once the flattened entries would
 * exceed the stdout bound the iteration stops with no further request and
 * the command fails with `OUTPUT_LIMIT`. `PAGE_LIMIT_EXCEEDED` is
 * `complete:false` with the resume cursor (exit 0); `REPEATED_CURSOR` and
 * client errors use the error mapping, and pages already read are not
 * printed.
 */
export async function runList(argv: readonly string[], ports: CallPorts): Promise<CallOutcome> {
  const id = transferOperations.list;
  let operationId: string | null = null;
  try {
    const parsed = parseList(argv);
    if (!parsed.ok) return usageFailure(argv, parsed);
    const args = parsed.value;
    const prepared = prepare(id, ports);
    if (!prepared.ok) return prepared.outcome;
    const { operation, config, client } = prepared;
    operationId = id;
    const blocked = admit(id, operation, config, { confirm: false, capture: false, output: false, transfer: false }, ports.capture !== undefined)
      ?? retryRefusal(operation, args.retry);
    if (blocked !== undefined) return refused(blocked, id);
    const query = {
      path: args.path,
      ...(args.sort === undefined ? {} : { sort: args.sort }),
      ...(args.order === undefined ? {} : { order: args.order }),
      ...(args.pageSize === undefined ? {} : { limit: args.pageSize }),
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
    };
    const options = {
      signal: ports.signal,
      ...(config.contextRevision === undefined ? {} : { contextRevision: config.contextRevision }),
      ...(args.maxPages === undefined ? {} : { maxPages: args.maxPages }),
      ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
      ...(args.retry ? { retry: {} } : {}),
    };
    const entries: unknown[] = [];
    const omitted: OmittedPointer[] = [];
    const seen = new Set<string>();
    let pages = 0;
    let nextCursor: unknown = null;
    let complete = true;
    let bytes = 0;
    try {
      // The client is the one the root created; the iterator's compile-time
      // mode binding is the client's runtime gate here, which admission
      // already passed (step 5).
      const iterator = directoryPages(client as unknown as ClientFor<'session', 'files.listPage'>, query as DirectoryQuery,
        options as DirectoryOptions);
      for await (const page of iterator) {
        const projected = projectedPage(operation, page.entries, page.nextCursor);
        if (projected === undefined) return performedFailure('INTERNAL', id);
        bytes += encoder.encode(JSON.stringify(projected.entries)).byteLength;
        // Leaving the loop ends the iteration with no further request.
        if (bytes > limits.stdoutBytes) return performedFailure('OUTPUT_LIMIT', id);
        entries.push(...projected.entries);
        for (const pointer of projected.omitted) {
          const key = JSON.stringify([pointer.in, pointer.path]);
          if (!seen.has(key)) omitted.push(pointer);
          seen.add(key);
        }
        pages += 1;
        nextCursor = projected.nextCursor;
      }
    } catch (error) {
      if (!(record(error) && error.name === 'FilestorHelperError' && error.code === 'PAGE_LIMIT_EXCEEDED')) {
        return clientFailure(error, id, config.tokenConfigured, false);
      }
      complete = false;
    }
    const view = { kind: 'directory', entries, pages, nextCursor, complete };
    return success(id, sentMode(operation, config.mode), { view, omitted, outcome: null, partialFailure: null, exitCode: 0 }, null);
  } catch {
    return internal(operationId, false);
  }
}
