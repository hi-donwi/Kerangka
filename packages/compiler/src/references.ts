/**
 * The references a model declares between its entities.
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { KIRDocument } from "./types.js";

/** One `ref(Target)` field: `entity.field` holds the key of a record of `target`. */
export interface DeclaredReference {
  readonly entity: string;
  readonly field: string;
  readonly target: string;
}

/**
 * Every field that points to a record of another entity of the same model, in the order the
 * entities and fields are declared.
 *
 * A store that does not have a database to hold the foreign keys uses this to enforce the same
 * ones. A reference whose target is not an entity of this model, such as a reference into
 * another bounded context, is an id and nothing more (PLAN.md section 14), so it is left out.
 */
export function declaredReferences(kir: KIRDocument): DeclaredReference[] {
  const found: DeclaredReference[] = [];
  for (const [entityName, entity] of Object.entries(kir.entities ?? {})) {
    for (const [fieldName, field] of Object.entries(entity.fields ?? {})) {
      if (field.type !== "ref" || !field.target) continue;
      if (!kir.entities[field.target]) continue;
      found.push({ entity: entityName, field: fieldName, target: field.target });
    }
  }
  return found;
}
