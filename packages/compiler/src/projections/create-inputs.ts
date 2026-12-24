import type { FieldDefinition, KIRDocument } from "../types.js";

/**
 * What a create may be sent besides the fields of the entity: the inputs of the `create` action that
 * the model declares, which its statements read and which are not stored (ADR-0064).
 */
export function createInputs(entity: KIRDocument["entities"][string]): [string, FieldDefinition][] {
  return Object.entries(entity.actions?.create?.input ?? {}).filter(([name]) => !Object.hasOwn(entity.fields, name));
}
