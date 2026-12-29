import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { callCheck } from './check.js';
import type { OperatorConfiguration } from './config.js';
import { createExecutor, invalidArguments } from './execute.js';
import type { CallClient, FilePort } from './execute.js';
import type { ClientLabelCell } from './label.js';
import { callMetadata, toolError } from './metadata.js';
import { boardToolTable, fileToolTable, toolTable } from './policy.js';
import type { BoardToolEntry, FileToolEntry, ToolEntry } from './policy.js';
import { checkToolName, serverInstructions, toolList } from './tools.js';
// The pinned Protocol parses a request with its registration schema before any
// handler, and reports that parse failure as InternalError (-32603). Replace
// malformed list params with a fixed marker instead: the list handler below
// then refuses it as InvalidParams (-32602). The marker never contains or
// reflects client input.
const malformed = () => ({ malformed: true }) as never;
// tools/call params pass through registration unchanged: the always-failing
// refinement makes `catch` return the parsed message's own params object. The
// pinned Server's official tools/call validation then refuses malformed params
// as InvalidParams (-32602) before any handler runs, as before. Copying
// through the official record schema would drop an own top-level `__proto__`
// argument key; kept, it reaches the client's snapshot guard, which refuses it.
const callSchema = CallToolRequestSchema.extend({ params: CallToolRequestSchema.shape.params.refine(() => false).catch((context) => context.input as never) });
const listSchema = ListToolsRequestSchema.extend({ params: ListToolsRequestSchema.shape.params.catch(malformed) });
const invalidParams = () => new McpError(ErrorCode.InvalidParams, 'INVALID_PARAMS');
/**
 * The protocol adapter (docs/design/mcp-execution.md sections 5.4, 6 and
 * 9, and 11). It evaluates the frozen operation and file-tool tables once,
 * registers exactly the listed tools and passes each execution request's
 * abort signal to the executor. `client` is the typed client from the
 * composition root, or undefined in discovery-only mode, where the tables
 * are empty. `files` is the file port, present exactly when execution and
 * operator roots are configured. `label` is the client's `Filestor-Client`
 * label cell (board-agent-workflow.md section 2): it is settled once, from the
 * MCP client's `initialize` `clientInfo`, when that client reports
 * `notifications/initialized`. No tool call reaches it.
 */
export function createFilestorServer(catalog: Record<string, unknown>, components: Record<string, unknown>, inputSchemas: Record<string, unknown>,
  configuration: OperatorConfiguration, client: CallClient | undefined, files?: FilePort, label?: ClientLabelCell) {
  const table = toolTable(catalog, inputSchemas, configuration);
  const fileTable = fileToolTable(catalog, configuration);
  const boardTable = boardToolTable(catalog, configuration);
  const tools = toolList(catalog, table, configuration, fileTable, boardTable);
  const operations = new Map<string, ToolEntry | FileToolEntry | BoardToolEntry>([...fileTable, ...boardTable, ...table].map((entry) => [entry.name, entry]));
  if ((configuration.mode === null) !== (client === undefined)) throw new Error('INVALID_COMPOSITION');
  // The file port exists exactly when execution and operator roots are configured (section 11.1).
  if ((files !== undefined) !== (client !== undefined && configuration.roots.length > 0)) throw new Error('INVALID_COMPOSITION');
  const execute = client === undefined ? undefined : createExecutor(client, configuration, files);
  const server = new Server({ name: 'filestor-contract-discovery', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: serverInstructions(configuration) });
  // The first initialized client fixes the label for this process; a later
  // initialize cannot change it.
  if (label !== undefined) server.oninitialized = () => { label.settle(server.getClientVersion()); };
  server.setRequestHandler(listSchema, request => {
    if (Object.keys(request.params ?? {}).some(key => key !== '_meta')) throw invalidParams();
    return { tools };
  });
  server.setRequestHandler(callSchema, (request, extra) => {
    if (typeof request.params !== 'object' || request.params === null || typeof request.params.name !== 'string') throw invalidParams();
    // Own entries avoid a member read named like the legacy function property.
    const params = new Map(Object.entries(request.params));
    const name = request.params.name, operation = operations.get(name);
    if ([...params.keys()].some(key => !['name', 'arguments', '_meta'].includes(key))) {
      return name === checkToolName ? invalidArguments() : operation !== undefined ? invalidArguments(operation.operationId) : toolError('INVALID_ARGUMENTS');
    }
    if (name === checkToolName) return callCheck(params.get('arguments'), catalog, configuration, table, fileTable);
    // A hidden or unknown operation has no entry: the existing UNKNOWN_TOOL, with no fetch.
    if (operation !== undefined && execute !== undefined) return execute(operation, params.get('arguments'), extra.signal);
    return callMetadata(name, params.get('arguments'), catalog, components, inputSchemas);
  });
  return server;
}
