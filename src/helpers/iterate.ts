/**
 * The directory page iterator (docs/design/transfer-helpers.md section 5)
 * over `files.listPage` only. It is lazy and sequential: one request per
 * consumer pull, no prefetch, no parallelism. Cursors are opaque: the server's
 * `nextCursor` is sent back verbatim and never parsed, built or ordered. Only
 * a null `nextCursor` ends the iteration; ACL-emptied pages are yielded. A
 * cursor already used in this iteration (the starting one included) is
 * refused before another request, and the repeating page is not yielded.
 * `maxPages` bounds the pages yielded; the next pull past it throws without a
 * request. Client errors pass through unchanged, and nothing is retried here.
 */
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, OperationInput } from '../client/index.js';
import type { Components } from '../contract.js';
import { callOptionKeys, callOptions, closedRecord, invalidOptions, releaseResult, resultIs } from './options.js';
import type { Caller, ClientFor } from './options.js';

export type FileEntry = Components['schemas']['FileEntry'];
/** The fixed query of one iteration, plus an optional starting cursor. */
export type DirectoryQuery = OperationInput<'files.listPage'>['query'];

/** One yielded page. `entries` is the client's payload, unchanged. */
export interface DirectoryPageItem {
  readonly entries: FileEntry[];
  readonly nextCursor: string | null;
  /** Zero-based index of the page within this iteration. */
  readonly pageIndex: number;
}

export interface DirectoryOptions extends CallOptions {
  /** Integer 1 to 100,000; default 1,000. */
  readonly maxPages?: number;
}

const queryKeys: readonly string[] = ['path', 'sort', 'order', 'limit', 'cursor'];
const optionKeys: readonly string[] = ['maxPages', ...callOptionKeys];
const defaultMaxPages = 1_000;
const maxMaxPages = 100_000;

interface Page {
  readonly entries: FileEntry[];
  readonly nextCursor: string | null;
}

/** The page of a `files.listPage` result, or UNEXPECTED_RESULT. */
function pageOf(result: unknown): Page {
  if (resultIs(result, 'data', 200)) {
    const data: unknown = (result as { data?: unknown }).data;
    if (data !== null && typeof data === 'object') {
      const { entries, nextCursor } = data as { entries?: unknown; nextCursor?: unknown };
      if (Array.isArray(entries) && (typeof nextCursor === 'string' || nextCursor === null)) return { entries: entries as FileEntry[], nextCursor };
    }
  }
  releaseResult(result);
  throw new FilestorHelperError('UNEXPECTED_RESULT', 'files.listPage', false, false);
}

async function* pages(caller: Caller<'files.listPage'>, base: Readonly<Record<string, unknown>>, start: { readonly cursor: unknown } | undefined,
  maxPages: number, options: CallOptions): AsyncGenerator<DirectoryPageItem, void, undefined> {
  // Every cursor sent in this iteration, as opaque values.
  const seen = new Set<unknown>();
  let next = start;
  if (next !== undefined) seen.add(next.cursor);
  for (let pageIndex = 0; ; pageIndex += 1) {
    // The bound is checked before a request, so reaching it sends nothing.
    if (pageIndex === maxPages) throw new FilestorHelperError('PAGE_LIMIT_EXCEEDED', 'files.listPage', false, false);
    const query = next === undefined ? base : { ...base, cursor: next.cursor };
    const result = await caller.call('files.listPage', { query } as OperationInput<'files.listPage'>, options);
    const page = pageOf(result);
    if (page.nextCursor !== null && seen.has(page.nextCursor)) throw new FilestorHelperError('REPEATED_CURSOR', 'files.listPage', false, false);
    yield Object.freeze({ entries: page.entries, nextCursor: page.nextCursor, pageIndex });
    if (page.nextCursor === null) return;
    seen.add(page.nextCursor);
    next = { cursor: page.nextCursor };
  }
}

/**
 * Iterates the pages of one directory listing. The query and options are
 * snapshotted when this is called, so an invalid option throws
 * `INVALID_OPTIONS` here, before any request. `path`, `sort`, `order` and
 * `limit` stay fixed; an optional `cursor` resumes an earlier iteration.
 */
export function directoryPages<M extends AuthMode>(client: ClientFor<M, 'files.listPage'>, query: DirectoryQuery,
  options?: DirectoryOptions): AsyncGenerator<DirectoryPageItem, void, undefined> {
  const fields = closedRecord(query, queryKeys, 'files.listPage', false);
  const settings = closedRecord(options, optionKeys, 'files.listPage', true);
  const maxPages = settings.has('maxPages') ? settings.get('maxPages') : defaultMaxPages;
  if (typeof maxPages !== 'number' || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > maxMaxPages) throw invalidOptions('files.listPage');
  const call = callOptions(settings, 'files.listPage');
  const start = fields.has('cursor') ? { cursor: fields.get('cursor') } : undefined;
  fields.delete('cursor');
  const base = Object.freeze(Object.fromEntries(fields));
  return pages(client as unknown as Caller<'files.listPage'>, base, start, maxPages, call);
}

async function* flatten(source: AsyncGenerator<DirectoryPageItem, void, undefined>): AsyncGenerator<FileEntry, void, undefined> {
  for await (const page of source) yield* page.entries;
}

/** The entries of every page, in order, with the same bounds and errors as
 * `directoryPages` (decision D3). */
export function directoryEntries<M extends AuthMode>(client: ClientFor<M, 'files.listPage'>, query: DirectoryQuery,
  options?: DirectoryOptions): AsyncGenerator<FileEntry, void, undefined> {
  return flatten(directoryPages(client, query, options));
}
