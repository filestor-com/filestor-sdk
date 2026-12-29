/** Source-pinned contract only. HTTP execution is intentionally not implemented. */
import { operations, components } from './generated/catalog.js';
import { inputSchemas } from './generated/input-schemas.js';

// Generated metadata is acyclic JSON data. Freeze every nested object/array at
// this export boundary so JavaScript consumers cannot rewrite shared policy or
// schemas. This deterministic in-memory operation performs no I/O or wiring.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export type { paths as Paths, components as Components, operations as Operations } from './generated/api.js';
export const operationCatalog: typeof operations = deepFreeze(operations);
export const schemaComponents = deepFreeze(components);
export type { OperationId } from './generated/catalog.js';
/** Per-operation input JSON Schemas, emitted from the plan that produces the
 * client's generated validators (docs/design/mcp-execution.md decision D8).
 * Every operation except the multipart `files.upload` has one. */
export const operationInputSchemas: typeof inputSchemas = deepFreeze(inputSchemas);
export type { InputSchemaOperationId, JsonSchemaValue, OperationInputSchema } from './generated/input-schemas.js';
