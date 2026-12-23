/**
 * The rules of a model that a store enforces on its own, when it has no database to do it.
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { DeclaredReference, declaredReferences } from "./references.js";
import { KIRDocument } from "./types.js";

/** One `unique` field: no two records of `entity`, or of one tenant's, hold the same value in `field`. */
export interface DeclaredUnique {
  readonly entity: string;
  readonly field: string;
}

/**
 * The `unique` fields of a model, in the order the entities and fields are declared. The key of
 * an entity is left out: it is the identity of a record, which a store already keeps apart.
 */
export function declaredUniques(kir: KIRDocument): DeclaredUnique[] {
  const found: DeclaredUnique[] = [];
  for (const [entityName, entity] of Object.entries(kir.entities ?? {})) {
    const key = entity.key ?? "id";
    for (const [fieldName, field] of Object.entries(entity.fields ?? {})) {
      if (field.unique && fieldName !== key) found.push({ entity: entityName, field: fieldName });
    }
  }
  return found;
}

/** The property that is the key of each entity: the one a record is stored and looked up by. */
export function declaredKeys(kir: KIRDocument): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [entityName, entity] of Object.entries(kir.entities ?? {})) {
    keys[entityName] = entity.key ?? "id";
  }
  return keys;
}

/** What a store without a database enforces for a model: its references, unique fields and keys, within each tenant. */
export interface DeclaredStoreRules {
  readonly references: DeclaredReference[];
  readonly uniques: DeclaredUnique[];
  readonly keys: Record<string, string>;
  readonly multitenant: boolean;
}

/**
 * Everything `MemoryStore` needs to hold a model to what a database would: pass it as the
 * store's options.
 */
export function declaredStoreRules(kir: KIRDocument): DeclaredStoreRules {
  return {
    references: declaredReferences(kir),
    uniques: declaredUniques(kir),
    keys: declaredKeys(kir),
    multitenant: kir.multitenancy !== undefined,
  };
}
