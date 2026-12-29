/**
 * The MCP server's `Filestor-Client` label (docs/design/board-agent-workflow.md
 * section 2). The typed client is created before the MCP client's
 * `initialize`, so the composition root hands it the cell's `current` getter,
 * which the client calls per request that carries the bearer token. Until the
 * MCP client has initialized, the label is `filestor-mcp`. The protocol
 * adapter then settles the cell once, from the `initialize` request's
 * `clientInfo`, and it never changes again in this process.
 *
 * `clientInfo.name` is mapped through a closed allowlist; any other name, or
 * a missing or malformed `clientInfo`, is `filestor-mcp`. Each allowlisted
 * name is confirmed by a recorded `initialize` fixture
 * (tests/fixtures/initialize/). An allowlisted label carries the client's
 * `clientInfo.version` only when it is within the server's version grammar,
 * as both recorded fixtures' versions are; otherwise it carries none. No tool
 * argument, operation input or environment variable reaches this module.
 */

/** The label of an unknown or not yet initialized MCP client. */
export const fallbackClientLabel = 'filestor-mcp';

/** `clientInfo.name` to label, each name confirmed by a recorded fixture:
 * Claude Code 2.1.330 sends `claude-code`; the Codex CLI 0.169.0 sends
 * `codex-mcp-client` (openai/codex codex-rs/codex-mcp/src/rmcp_client.rs). */
const allowlist = new Map([['claude-code', 'claude-code'], ['codex-mcp-client', 'codex']]);

/** The server's `Filestor-Client` version grammar. */
const versionGrammar = /^[0-9A-Za-z.+-]{1,32}$/;

/** The label for one `initialize` `clientInfo`. */
export function mcpClientLabel(clientInfo: unknown): string {
  if (clientInfo === null || typeof clientInfo !== 'object') return fallbackClientLabel;
  const { name, version } = clientInfo as { readonly name?: unknown; readonly version?: unknown };
  const label = typeof name === 'string' ? allowlist.get(name) : undefined;
  if (label === undefined) return fallbackClientLabel;
  return typeof version === 'string' && versionGrammar.test(version) ? label + '/' + version : label;
}

/** The process's label cell: `current` is the client's getter; `settle`
 * fixes the label from the first initialized MCP client's `clientInfo`. */
export interface ClientLabelCell {
  readonly current: () => string;
  readonly settle: (clientInfo: unknown) => void;
}

export function createClientLabel(): ClientLabelCell {
  let settled: string | undefined;
  return Object.freeze({
    current: () => settled ?? fallbackClientLabel,
    settle: (clientInfo: unknown) => {
      settled ??= mcpClientLabel(clientInfo);
    },
  });
}
