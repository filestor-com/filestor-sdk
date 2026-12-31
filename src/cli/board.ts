/**
 * Pure orchestration of `filestor board context <boardId> <issueId>`
 * (docs/design/board-agent-workflow.md section 3; docs/design/cli-execution.md
 * sections 4, 5 and 7). A thin adapter like the file commands: it parses
 * argv, applies the CLI admission order unchanged to each of the context's
 * four reads, calls `boardWorkContext` from `@filestor/sdk/helpers` over the
 * client the composition root created, and prints the context as the result
 * of one envelope with exit 0. It reimplements no read, budget or
 * projection: the helper applies each read's public projection, and its
 * qualified omitted pointers become the envelope's `projection.omitted`. A
 * failed read maps through the existing client-error exit codes, naming the
 * read that failed.
 *
 * No I/O of its own: everything comes through the ports.
 */
import { boardWorkContext } from '@filestor/sdk/helpers';
import type { BoardWorkContextOperationId, ClientFor } from '@filestor/sdk/helpers';
import { admit, resolveOperation } from './admission.js';
import { parseBoardContext } from './args.js';
import { clientFailure, internal, prepare, refused, success, usageFailure } from './run.js';
import type { CallOutcome, CallPorts } from './run.js';

/** The reads of the context, in dispatch order; the first names the envelope. */
export const boardContextOperations: readonly BoardWorkContextOperationId[] = ['boardIssues.get', 'boardComments.list', 'boardComments.get',
  'boardPullRequests.list'];

/** The read a client or helper error names, or the context's first read. */
function failedRead(error: unknown): string {
  const named = error !== null && typeof error === 'object' ? (error as { readonly operationId?: unknown }).operationId : undefined;
  return boardContextOperations.find((id) => id === named) ?? 'boardIssues.get';
}

/**
 * Runs `filestor board context <boardId> <issueId> [--timeout-ms <n>]`.
 * Never throws. Every read is refused before any request unless the
 * configured mode can execute it (a token, in practice: `none` mode is
 * `API_TOKEN_REQUIRED`). The reads are never retried.
 */
export async function runBoardContext(argv: readonly string[], ports: CallPorts): Promise<CallOutcome> {
  const primary = 'boardIssues.get';
  let operationId: string | null = null;
  try {
    const parsed = parseBoardContext(argv);
    if (!parsed.ok) return usageFailure(argv, parsed);
    const args = parsed.value;
    const prepared = prepare(primary, ports);
    if (!prepared.ok) return prepared.outcome;
    const { config, client } = prepared;
    operationId = primary;
    for (const id of boardContextOperations) {
      const operation = resolveOperation(ports.catalog, id);
      if (operation === undefined) return internal(id, false);
      const blocked = admit(id, operation, config, { confirm: false, capture: false, output: false, transfer: false }, ports.capture !== undefined);
      if (blocked !== undefined) return refused(blocked, id);
    }
    const options = {
      signal: ports.signal,
      ...(config.contextRevision === undefined ? {} : { contextRevision: config.contextRevision }),
      ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    };
    let context;
    try {
      // The client is the one the root created; admission above is the
      // runtime gate for each read, and the client's own gate still applies.
      context = await boardWorkContext(client as unknown as ClientFor<'apiToken', BoardWorkContextOperationId>,
        { boardId: args.boardId, issueId: args.issueId }, options);
    } catch (error) {
      return clientFailure(error, failedRead(error), config.tokenConfigured, false);
    }
    const { projection, ...view } = context;
    return success(primary, config.mode, { view, omitted: projection.omitted, outcome: null, partialFailure: null, exitCode: 0 }, null);
  } catch {
    return internal(operationId, false);
  }
}
