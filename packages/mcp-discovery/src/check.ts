/**
 * The `filestor_operations_check` report (docs/design/mcp-execution.md
 * section 6.1, decision D6, Appendix A.7). Pure and read-only: it makes no
 * network call and reads configuration only through the frozen operator
 * configuration, so it never reveals a configured value. It shares the
 * admission rule with the tool table and asserts that they agree, so the
 * report always names the tool the server actually lists. Under the
 * operator exposure policy it names the tier when it is not enabled, each
 * risk category that is not enabled, whether the allowlist excludes the
 * operation, and whether operator retry applies to it.
 */
import type { OperatorConfiguration } from './config.js';
import { errorResult, invalidArguments } from './execute.js';
import type { ToolResult } from './execute.js';
import {
  admission, allowlisted, binaryOutput, enableableRisks, executionEntry, exposureOf, fileToolAdmission, fileTools, member, mcpTiers, retrySafe,
  risksOf, tokenReleaseGated,
} from './policy.js';
import type { FileToolEntry, Refusal, ToolEntry } from './policy.js';

type Dictionary = Readonly<Record<string, unknown>>;

const refusalFields = (refusal: Refusal): Dictionary => Object.fromEntries(Object.entries({
  code: refusal.code, reason: refusal.reason, tokenConfigured: refusal.tokenConfigured,
}).filter(([, value]) => value !== undefined));

/** The supported alternatives for an operation that is never an operation tool. */
function alternatives(operation: Dictionary): readonly string[] {
  const exposure = exposureOf(operation);
  if (exposure === 'browser-only') return ['browser-flow'];
  if (exposure !== 'trusted-sdk') return [];
  const risks = risksOf(operation);
  return [risks.includes('secret-output') && risks.includes('write') ? 'filestor-cli-capture' : 'filestor-cli', 'trusted-sdk-consumer'];
}

/**
 * The `fileTool` member (section 6.1) for an operation served by a
 * composite file tool, or null: the tool name when the frozen file-tool
 * table lists it, else the first file-tool gate that refuses. Throws if the
 * gates and the table disagree.
 */
function fileToolReport(operationId: string, operation: Dictionary, configuration: OperatorConfiguration, fileTable: readonly FileToolEntry[])
  : Dictionary | null {
  const served = fileTools.find(([, id]) => id === operationId);
  if (served === undefined) return null;
  const [name, , transfer] = served;
  const refused = fileToolAdmission(transfer, operationId, operation, configuration);
  const listed = fileTable.some((entry) => entry.name === name && entry.operationId === operationId);
  if ((refused === undefined) !== listed) throw new Error('INCONSISTENT_TABLE');
  return { tool: listed ? name : null, refusal: refused === undefined ? null : refusalFields(refused) };
}

/** The report for one catalog operation. Throws if the admission rule and
 * the table, or the file-tool gates and the file-tool table, disagree,
 * which the caller reports as `INTERNAL`. Each operation served by a file
 * tool is still reported by its operation-tool admission; the file-tool
 * gates are reported separately in `fileTool`. */
export function checkReport(operationId: string, operation: Dictionary, configuration: OperatorConfiguration,
  table: readonly ToolEntry[], fileTable: readonly FileToolEntry[] = []): Dictionary {
  const configured = configuration.mode !== null;
  const refused = admission(operationId, operation, configuration);
  const tool = table.find((entry) => entry.operationId === operationId);
  if ((refused === undefined) !== (tool !== undefined)) throw new Error('INCONSISTENT_TABLE');
  const exposure = exposureOf(operation);
  const risks = risksOf(operation);
  const token = executionEntry(operation, 'apiToken');
  const transferTool = fileTools.find(([, id]) => id === operationId)?.[0] ?? null;
  const safe = retrySafe(operation);
  return {
    version: 1,
    operationId,
    executionConfigured: configured,
    mode: configuration.mode,
    tokenConfigured: configuration.tokenConfigured,
    tool: tool === undefined ? null : tool.name,
    admission: refused === undefined ? 'admitted' : 'refused',
    refusal: refused === undefined ? null : refusalFields(refused),
    execution: configuration.mode === 'apiToken' ? { apiToken: token } : { none: executionEntry(operation, 'none'), apiToken: token },
    tokenReleaseGated: tokenReleaseGated(operation),
    exposure,
    exposureEnabled: configured && mcpTiers.includes(exposure) && configuration.policy.tiers.includes(exposure),
    risks,
    // Never-enableable risks are always listed, as admission always refuses them.
    risksNotEnabled: risks.filter((risk) => !configured || !enableableRisks.includes(risk) || !configuration.policy.risks.includes(risk)),
    allowlisted: allowlisted(operationId, operation, configuration),
    transferTool,
    fileTool: fileToolReport(operationId, operation, configuration, fileTable),
    binaryOutput: binaryOutput(operation),
    retrySafe: safe,
    retryEnabled: configured && configuration.policy.retry && safe,
    alternatives: alternatives(operation),
  };
}

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A `filestor_operations_check` call: exactly one own `operationId` naming
 * a catalog operation, else `INVALID_ARGUMENTS`. */
export function callCheck(args: unknown, catalog: Dictionary, configuration: OperatorConfiguration, table: readonly ToolEntry[],
  fileTable: readonly FileToolEntry[] = []): ToolResult {
  if (!record(args)) return invalidArguments();
  const input = Object.entries(args);
  const [first] = input;
  if (input.length !== 1 || first === undefined || first[0] !== 'operationId' || typeof first[1] !== 'string' || !Object.hasOwn(catalog, first[1])) {
    return invalidArguments();
  }
  const operationId = first[1];
  const operation = member(catalog, operationId);
  try {
    if (!record(operation)) throw new Error('INVALID_METADATA');
    const report = checkReport(operationId, operation, configuration, table, fileTable);
    return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report };
  } catch {
    return errorResult({ code: 'INTERNAL', class: 'internal', operationId, outcomeUnknown: false });
  }
}
