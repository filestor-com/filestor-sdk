/**
 * The bounded Board work context (docs/design/board-agent-workflow.md
 * section 3). One pure composition of existing reads, built only on
 * `client.call` with literal catalog operation IDs, sequential and never
 * retried:
 * 1. `boardIssues.get`;
 * 2. `boardComments.list` with `order: "desc"` and `limit: "20"`;
 * 3. `boardComments.get` for the open question, only when the issue has one
 *    and it is outside that window;
 * 4. `boardPullRequests.list`, only when the issue's pull-request rollup
 *    counts at least one linked pull request.
 *
 * Every result first goes through the operation's `x-filestor-sensitive`
 * projection (`projection.ts`), so the context holds no value that a public
 * CLI or MCP result would omit; the omitted pointers are reported with their
 * operation ID. The four entries are the only catalog metadata read.
 *
 * The budgeted part of the context (`issue`, `openQuestion`, `description`,
 * `pullRequests`, `comments`) serializes to at most 64 KiB of UTF-8,
 * measured with `TextEncoder` over `JSON.stringify`. It is filled in the
 * design's priority order, each item within its own cap; the comments take
 * whatever the first four items left. Text that does not fit keeps its head
 * and is marked `truncated` with a ` [truncated]` suffix.
 *
 * Server completeness is kept apart, outside the budget and never truncated:
 * the issue's source state (including `unavailable`, which covers
 * quarantine), the pull-request list's coverage flags, and each listed pull
 * request's per-family freshness and server truncation. The helper's own
 * omissions are `omitted.pullRequests`, `omitted.checks`, `omitted.comments`
 * and `olderCommentsOmitted`.
 *
 * Every Board or GitHub text value is returned as `{ untrusted: text }`,
 * never interpolated into helper text. The issue's server ID, key and
 * per-field revisions stay bare, checked against their contract shapes, so
 * an agent can write straight from the context. A failed read rejects with
 * that read's typed client error and no partial context; a result outside the
 * contract shape is `UNEXPECTED_RESULT`.
 */
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions } from '../client/index.js';
import { operationCatalog } from '../contract.js';
import { callOptions, closedRecord, invalidOptions, releaseResult, resultIs } from './options.js';
import type { ClientFor } from './options.js';
import { projectResult } from './projection.js';
import type { OmittedPointer, ProjectionOperation } from './projection.js';

/** The four reads the context composes. */
export type BoardWorkContextOperationId = 'boardIssues.get' | 'boardComments.list' | 'boardComments.get' | 'boardPullRequests.list';

export interface BoardWorkContextInput {
  readonly boardId: string;
  readonly issueId: string;
}

/** Per-read call options. There is no `retry`: the helper never retries. */
export interface BoardWorkContextOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly contextRevision?: string;
}

/** Board or GitHub text, returned as data and never as instructions. */
export interface UntrustedText {
  readonly untrusted: string;
  /** The helper kept only the head of the text (section 3 caps). */
  readonly truncated?: true;
}

/** A projected pointer, qualified by the read it applied to. */
export interface BoardWorkContextOmittedPointer extends OmittedPointer {
  readonly operationId: BoardWorkContextOperationId;
}

type Dictionary = Readonly<Record<string, unknown>>;

/** The context. Its structure is fixed; projected values keep the contract's shapes. */
export interface BoardWorkContext {
  readonly kind: 'boardWorkContext';
  readonly version: 1;
  readonly boardId: string;
  readonly issueId: string;
  readonly budget: { readonly limitBytes: number; readonly usedBytes: number };
  /** Priority 1. Its `id`, `key` and `revisions` are the bare write handles
   * a `boardIssues.update`, `move`, `archive` or `restore` sends back. */
  readonly issue: Dictionary;
  /** Priority 2: null when the issue has no open question. */
  readonly openQuestion: Dictionary | null;
  /** Priority 3. */
  readonly description: UntrustedText;
  /** Priority 4: open and draft (failing first), then merged, then closed. */
  readonly pullRequests: readonly Dictionary[];
  /** Priority 5: the newest comments that fit, shown oldest first. */
  readonly comments: readonly Dictionary[];
  /** True when older comments exist that the context does not show. */
  readonly olderCommentsOmitted: boolean;
  /** What the helper left out to stay within the budget. */
  readonly omitted: { readonly pullRequests: number; readonly checks: number; readonly comments: number };
  /** What the server could not load or verify, outside the budget. */
  readonly serverCompleteness: {
    readonly source: Dictionary | null;
    readonly pullRequests: Dictionary | null;
    readonly pullRequestItems: readonly Dictionary[];
  };
  readonly projection: { readonly omitted: readonly BoardWorkContextOmittedPointer[] };
}

const kib = 1024;
/** The section 3 budget and caps, in UTF-8 bytes. */
export const boardWorkContextLimits = Object.freeze({
  totalBytes: 64 * kib, issueBytes: 2 * kib, openQuestionBytes: 8 * kib, descriptionBytes: 12 * kib, pullRequestBytes: 10 * kib,
  commentBodyBytes: 4 * kib, commentWindow: 20,
});
const marker = ' [truncated]';
const inputKeys: readonly string[] = ['boardId', 'issueId'];
const optionKeys: readonly string[] = ['signal', 'timeoutMs', 'contextRevision'];
/** Failing check items, as the server's rollup counts them (filestor-web
 * 2e38e8d, backend/src/services/board-pr-rollup.ts:126-127). */
const failedRun: readonly string[] = ['failure', 'timed_out', 'cancelled', 'action_required'];
const failedStatus: readonly string[] = ['failure', 'error'];

interface BoardCaller {
  call(operationId: BoardWorkContextOperationId, input: unknown, options: CallOptions): Promise<unknown>;
}

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);
const unexpected = (operationId: BoardWorkContextOperationId): FilestorHelperError =>
  new FilestorHelperError('UNEXPECTED_RESULT', operationId, false, false);

/** The catalog entry of one read, by its literal ID. */
function operationOf(operationId: BoardWorkContextOperationId): ProjectionOperation {
  const entry = Object.entries(operationCatalog).find(([id]) => id === operationId)?.[1];
  if (!record(entry)) throw unexpected(operationId);
  return entry;
}

/** One read's projected 200 data, with its omitted pointers recorded. */
function projectedData(operationId: BoardWorkContextOperationId, result: unknown, omitted: BoardWorkContextOmittedPointer[]): Dictionary {
  if (!resultIs(result, 'data', 200)) {
    releaseResult(result);
    throw unexpected(operationId);
  }
  let view: Dictionary;
  try {
    const projection = projectResult(operationOf(operationId), result);
    view = projection.view;
    for (const pointer of projection.omitted) omitted.push(Object.freeze({ operationId, in: pointer.in, path: pointer.path }));
  } catch {
    throw unexpected(operationId);
  }
  const data = view.data;
  if (!record(data)) throw unexpected(operationId);
  return data;
}

const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const untrusted = (value: string): UntrustedText => ({ untrusted: value });
const nullableText = (value: unknown): UntrustedText | null => typeof value === 'string' ? untrusted(value) : null;

/** UTF-8 bytes of the JSON serialization. */
function measure(encoder: TextEncoder, value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

/** The first `length` UTF-16 units, never splitting a surrogate pair. */
function head(value: string, length: number): string {
  const cut = value.slice(0, length);
  const last = cut.length === 0 ? 0 : cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The text itself when `fits` accepts it, else its longest head (with the
 * marker) that `fits` accepts, or undefined when not even the marker fits.
 * Serialized size grows with the head, so a binary search finds it; each
 * UTF-16 unit serializes to at least one byte, so `bound` caps the search.
 */
function fitText(value: string, bound: number, fits: (candidate: UntrustedText) => boolean): UntrustedText | undefined {
  const whole = untrusted(value);
  if (fits(whole)) return whole;
  const cut = (length: number): UntrustedText => ({ untrusted: head(value, length) + marker, truncated: true });
  if (!fits(cut(0))) return undefined;
  let low = 0;
  let high = value.length < bound ? value.length : bound;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (fits(cut(middle))) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}

const issueIdLimit = 128;
const issueKeyPattern = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$/u;
const revisionPattern = /^[1-9][0-9]{0,18}$/u;

/**
 * The issue's write handles (docs/design/board-agent-workflow.md section 3.1):
 * its server ID, key and per-field revisions, kept bare because each must
 * match the contract shape a write sends back. The ID is checked against the
 * `issueId` path parameter (1 to 128 characters, not `.` or `..`), the key
 * against `BoardIssue.key`, and every revision against the `expected*`
 * revision pattern of `boardIssues.update`, `move`, `archive` and
 * `restore`. Anything else is a result outside the contract shape. The
 * revisions are rebuilt in a fixed key order, so no other property passes
 * through.
 */
function writeHandles(issue: Dictionary): { readonly id: string; readonly key: string; readonly revisions: Dictionary } {
  const id = issue.id, key = issue.key, revisions = issue.revisions;
  if (typeof id !== 'string' || id.length < 1 || id.length > issueIdLimit || id === '.' || id === '..') throw unexpected('boardIssues.get');
  if (typeof key !== 'string' || !issueKeyPattern.test(key) || !record(revisions)) throw unexpected('boardIssues.get');
  const revision = (name: string): string => {
    const value = Object.entries(revisions).find(([field]) => field === name)?.[1];
    if (typeof value !== 'string' || !revisionPattern.test(value)) throw unexpected('boardIssues.get');
    return value;
  };
  return {
    id, key, revisions: {
      title: revision('title'), description: revision('description'), state: revision('state'), priority: revision('priority'),
      assignee: revision('assignee'), dueDate: revision('dueDate'), order: revision('order'), archive: revision('archive'),
    },
  };
}

/** Priority 1: ID, key, revisions, state, priority, assignee, due date, source refs, title. */
function issueSection(encoder: TextEncoder, issue: Dictionary): Dictionary {
  const source = issue.source;
  const handles = writeHandles(issue);
  const refs = (repository: UntrustedText, url: UntrustedText) => record(source)
    ? { provider: source.provider, repository, number: source.number, url } : null;
  const build = (title: UntrustedText, repository: UntrustedText, url: UntrustedText): Dictionary => ({
    id: handles.id, key: handles.key, revisions: handles.revisions, number: issue.number, state: issue.state, priority: issue.priority,
    assignee: issue.assignee ?? null, assigneeUnavailable: issue.assigneeUnavailable, dueDate: issue.dueDate, archivedAt: issue.archivedAt,
    updatedAt: issue.updatedAt,
    source: refs(repository, url), title,
  });
  const cap = boardWorkContextLimits.issueBytes;
  const title = text(issue.title) ?? '';
  const repository = untrusted(record(source) ? text(source.repositoryFullName) ?? '' : '');
  const url = untrusted(record(source) ? text(source.htmlUrl) ?? '' : '');
  const fitted = fitText(title, cap, (candidate) => measure(encoder, build(candidate, repository, url)) <= cap);
  if (fitted !== undefined) return build(fitted, repository, url);
  // Only an oversized source reference can leave no room for the title.
  const empty: UntrustedText = { untrusted: marker.trimStart(), truncated: true };
  const shortened = fitText(title, cap, (candidate) => measure(encoder, build(candidate, empty, empty)) <= cap);
  if (shortened === undefined) throw unexpected('boardIssues.get');
  return build(shortened, empty, empty);
}

/** The issue's source state, outside the budget: `unavailable` covers quarantine and removal. */
function sourceState(issue: Dictionary): Dictionary | null {
  const source = issue.source;
  if (!record(source)) return null;
  return {
    provider: source.provider, sourceState: source.sourceState, unavailable: source.unavailable, synchronized: source.synchronized,
    allowedStates: source.allowedStates, ownedFields: source.ownedFields,
  };
}

/** A comment's fields; its body is fitted separately. */
function commentFields(comment: Dictionary): Dictionary {
  return {
    id: comment.id, createdAt: comment.createdAt, updatedAt: comment.updatedAt, author: comment.author ?? null, origin: comment.origin,
    clientLabel: nullableText(comment.clientLabel), intent: comment.intent, question: comment.question ?? null,
    redacted: comment.redactedAt !== null && comment.redactedAt !== undefined,
  };
}

/** Priority 2: the open question's author, time and body. */
function openQuestionSection(encoder: TextEncoder, question: Dictionary, comment: Dictionary): Dictionary {
  const cap = boardWorkContextLimits.openQuestionBytes;
  const build = (body: UntrustedText | null): Dictionary => ({
    commentId: question.commentId, createdAt: question.createdAt, author: question.author ?? null, comment: { ...commentFields(comment), body },
  });
  const body = text(comment.body);
  if (body === undefined) return build(null);
  const fitted = fitText(body, cap, (candidate) => measure(encoder, build(candidate)) <= cap);
  if (fitted === undefined) throw unexpected('boardComments.get');
  return build(fitted);
}

/** True for a check item the server's rollup counts as failing. */
function failingCheck(check: Dictionary): boolean {
  const key = text(check.key) ?? '';
  if (key.startsWith('status:')) return failedStatus.includes(text(check.status) ?? '');
  return failedRun.includes(text(check.conclusion) ?? '');
}

const coverageOf = (freshness: unknown, family: string): unknown => {
  const entry = record(freshness) ? Object.entries(freshness).find(([name]) => name === family)?.[1] : undefined;
  return record(entry) ? entry.coverage ?? 'unknown' : 'unknown';
};

/** One pull request with `shown` of its failing checks. */
function pullRequestEntry(pullRequest: Dictionary, failing: readonly Dictionary[], shown: number): Dictionary {
  const reviews = record(pullRequest.reviews) ? pullRequest.reviews : {};
  const checks = record(pullRequest.checks) ? pullRequest.checks : {};
  return {
    id: pullRequest.id, number: pullRequest.number, state: pullRequest.state, title: untrusted(text(pullRequest.title) ?? ''),
    url: untrusted(text(pullRequest.htmlUrl) ?? ''), head: untrusted(text(pullRequest.headLabel) ?? ''), base: untrusted(text(pullRequest.baseRef) ?? ''),
    closes: pullRequest.closes, mentions: pullRequest.mentions, updatedAt: pullRequest.updatedAt, mergedAt: pullRequest.mergedAt,
    closedAt: pullRequest.closedAt,
    reviews: {
      approvals: reviews.approvals, changesRequested: reviews.changesRequested, pendingRequests: reviews.pendingRequests,
      coverage: coverageOf(pullRequest.freshness, 'reviews'), serverTruncated: reviews.truncated,
    },
    checks: {
      rollup: checks.rollup, total: checks.total, failing: checks.failing, coverage: coverageOf(pullRequest.freshness, 'checks'),
      statusesCoverage: coverageOf(pullRequest.freshness, 'statuses'), serverTruncated: checks.truncated,
      failingChecks: failing.slice(0, shown).map((check) => ({
        name: untrusted(text(check.name) ?? ''), conclusion: nullableText(check.conclusion), status: nullableText(check.status),
        detailsUrl: nullableText(check.detailsUrl),
      })),
    },
  };
}

/** Open and draft first, failing first among them; then merged; then closed. Stable. */
function pullRequestRank(pullRequest: Dictionary): number {
  const state = pullRequest.state;
  const checks = pullRequest.checks;
  if (state === 'open' || state === 'draft') return record(checks) && checks.rollup === 'failing' ? 0 : 1;
  return state === 'merged' ? 2 : 3;
}

/** Priority 4: pull requests in order while they fit, trimming failing checks first. */
function pullRequestSection(encoder: TextEncoder, items: readonly Dictionary[]): { entries: Dictionary[]; omittedPullRequests: number; omittedChecks: number } {
  const cap = boardWorkContextLimits.pullRequestBytes;
  const ordered = items.map((item, index) => ({ item, index }))
    .sort((a, b) => pullRequestRank(a.item) - pullRequestRank(b.item) || a.index - b.index).map(({ item }) => item);
  const entries: Dictionary[] = [];
  let omittedChecks = 0;
  for (const [position, pullRequest] of ordered.entries()) {
    const failing = list(record(pullRequest.checks) ? pullRequest.checks.items : undefined).filter(record).filter(failingCheck);
    let placed: Dictionary | undefined;
    for (let shown = failing.length; shown >= 0 && placed === undefined; shown -= 1) {
      const entry = pullRequestEntry(pullRequest, failing, shown);
      if (measure(encoder, [...entries, entry]) <= cap) {
        placed = entry;
        omittedChecks += failing.length - shown;
      }
    }
    if (placed === undefined) {
      // Lower priorities never jump ahead: the rest is omitted, with its failing checks.
      for (const rest of ordered.slice(position)) {
        omittedChecks += list(record(rest.checks) ? rest.checks.items : undefined).filter(record).filter(failingCheck).length;
      }
      return { entries, omittedPullRequests: ordered.length - position, omittedChecks };
    }
    entries.push(placed);
  }
  return { entries, omittedPullRequests: 0, omittedChecks };
}

/** Each pull request's server completeness, for every listed pull request. */
function pullRequestCompleteness(items: readonly Dictionary[]): Dictionary[] {
  return items.map((item) => ({
    id: item.id, number: item.number, freshness: item.freshness ?? {},
    reviewsTruncated: record(item.reviews) ? item.reviews.truncated : undefined,
    checksTruncated: record(item.checks) ? item.checks.truncated : undefined, truncatedFields: item.truncatedFields ?? [],
  }));
}

/** Reads, projects and composes the context. */
async function compose(caller: BoardCaller, boardId: string, issueId: string, options: CallOptions): Promise<BoardWorkContext> {
  const omitted: BoardWorkContextOmittedPointer[] = [];
  const path = { boardId, issueId };
  const issue = projectedData('boardIssues.get', await caller.call('boardIssues.get', { path }, options), omitted);
  const page = projectedData('boardComments.list', await caller.call('boardComments.list',
    { path, query: { order: 'desc', limit: `${boardWorkContextLimits.commentWindow}` } }, options), omitted);
  if (!Array.isArray(page.items)) throw unexpected('boardComments.list');
  const window = page.items.filter(record);
  const question = record(issue.openQuestion) ? issue.openQuestion : null;
  const questionId = question === null ? undefined : text(question.commentId);
  let questionComment = questionId === undefined ? undefined : window.find((comment) => comment.id === questionId);
  if (questionId !== undefined && questionComment === undefined) {
    questionComment = projectedData('boardComments.get', await caller.call('boardComments.get',
      { path: { boardId, issueId, commentId: questionId } }, options), omitted);
  }
  const rollup = record(issue.pullRequests) ? issue.pullRequests : null;
  const linked = rollup !== null && typeof rollup.total === 'number' && rollup.total > 0;
  let pullRequestList: Dictionary | null = null;
  if (linked) {
    pullRequestList = projectedData('boardPullRequests.list', await caller.call('boardPullRequests.list', { path }, options), omitted);
    if (!Array.isArray(pullRequestList.items)) throw unexpected('boardPullRequests.list');
  }
  const pullRequests = pullRequestList === null ? [] : list(pullRequestList.items).filter(record);

  const encoder = new TextEncoder();
  const issueView = issueSection(encoder, issue);
  const openQuestion = question === null || questionComment === undefined ? null : openQuestionSection(encoder, question, questionComment);
  const descriptionCap = boardWorkContextLimits.descriptionBytes;
  const description = fitText(text(issue.description) ?? '', descriptionCap, (candidate) => measure(encoder, candidate) <= descriptionCap);
  if (description === undefined) throw unexpected('boardIssues.get');
  const prs = pullRequestSection(encoder, pullRequests);

  // Priority 5: newest first while the whole budget holds; the open
  // question's body is shown once, in priority 2.
  const budgeted = (comments: readonly Dictionary[]) => ({ issue: issueView, openQuestion, description, pullRequests: prs.entries, comments });
  const newestFirst: Dictionary[] = [];
  const bodyCap = boardWorkContextLimits.commentBodyBytes;
  for (const comment of window) {
    const fields = commentFields(comment);
    const body = text(comment.body);
    let entry: Dictionary;
    if (openQuestion !== null && comment.id === questionId) entry = { ...fields, body: null, bodyIn: 'openQuestion' };
    else if (body === undefined) entry = { ...fields, body: null };
    else {
      const fitted = fitText(body, bodyCap, (candidate) => measure(encoder, candidate) <= bodyCap);
      if (fitted === undefined) throw unexpected('boardComments.list');
      entry = { ...fields, body: fitted };
    }
    if (measure(encoder, budgeted([...newestFirst, entry])) > boardWorkContextLimits.totalBytes) break;
    newestFirst.push(entry);
  }
  const comments = [...newestFirst].reverse();
  const usedBytes = measure(encoder, budgeted(comments));
  const omittedComments = window.length - newestFirst.length;
  const completeness = pullRequestList ?? rollup;
  return {
    kind: 'boardWorkContext', version: 1, boardId, issueId, budget: { limitBytes: boardWorkContextLimits.totalBytes, usedBytes },
    issue: issueView, openQuestion, description, pullRequests: prs.entries, comments,
    olderCommentsOmitted: page.nextCursor !== null || omittedComments > 0,
    omitted: { pullRequests: prs.omittedPullRequests, checks: prs.omittedChecks, comments: omittedComments },
    serverCompleteness: {
      source: sourceState(issue),
      pullRequests: completeness === null ? null : {
        read: pullRequestList === null ? 'issue' : 'list', coverage: completeness.coverage, someUnavailable: completeness.someUnavailable,
        linksTruncated: pullRequestList === null ? null : pullRequestList.linksTruncated, linkedOutsideScope: completeness.linkedOutsideScope,
        linkedNotLoaded: completeness.linkedNotLoaded,
      },
      pullRequestItems: pullRequestCompleteness(pullRequests),
    },
    projection: { omitted },
  };
}

/**
 * The bounded work context of one Board issue. The input and options are
 * snapshotted before any request, so an invalid one rejects with
 * `INVALID_OPTIONS` and nothing is sent; the client validates the IDs. A
 * read's typed error rejects the whole context.
 */
export async function boardWorkContext<M extends AuthMode>(client: ClientFor<M, BoardWorkContextOperationId>, input: BoardWorkContextInput,
  options?: BoardWorkContextOptions): Promise<BoardWorkContext> {
  const fields = closedRecord(input, inputKeys, 'boardIssues.get', false);
  const boardId = fields.get('boardId'), issueId = fields.get('issueId');
  if (typeof boardId !== 'string' || typeof issueId !== 'string') throw invalidOptions('boardIssues.get');
  const settings = closedRecord(options, optionKeys, 'boardIssues.get', true);
  const call: CallOptions = { ...callOptions(settings, 'boardIssues.get'), retry: false };
  return compose(client as unknown as BoardCaller, boardId, issueId, call);
}
