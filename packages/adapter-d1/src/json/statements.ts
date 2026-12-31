/**
 * Statements that keep the projection, unique and reference tables of the JSON layout in step
 * with the metadata row they belong to.
 * License: Apache-2.0
 */

import { guardStatement } from "../shared-tables.js";
import { statement, type Statement, type UniqueCheck } from "../statements.js";
import type { JsonSchema } from "./schema.js";
import { projectValue, uniqueKey } from "./values.js";

export function projectedStatements(
  schema: JsonSchema,
  entityName: string,
  rowId: string,
  data: Record<string, unknown>
): Statement[] {
  const statements: Statement[] = [];
  for (const [field, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue;
    const projected = projectValue(schema.fieldType(entityName, field), value);
    statements.push(
      statement(
        `INSERT INTO "_d1_fields" (entity, row_id, field, value_text, value_num) VALUES (?, ?, ?, ?, ?)`,
        entityName,
        rowId,
        field,
        projected.text,
        projected.num
      )
    );
  }
  return statements;
}

export function uniqueChecksOf(schema: JsonSchema, entityName: string, data: Record<string, unknown>): UniqueCheck[] {
  const key = schema.keyOf(entityName);
  const checks: UniqueCheck[] = [];
  for (const [field, def] of Object.entries(schema.kir.entities[entityName]?.fields ?? {})) {
    const value = data[field];
    if (def.unique && field !== key && value !== null && value !== undefined && typeof value !== "object") {
      checks.push({ field, value });
    }
  }
  return checks;
}

export function uniqueStatements(
  schema: JsonSchema,
  entityName: string,
  rowId: string,
  tenant: string | null,
  data: Record<string, unknown>
): Statement[] {
  return uniqueChecksOf(schema, entityName, data).map((check) =>
    statement(
      `INSERT INTO "_d1_unique" (entity, row_id, tenant_key, field, value_key) VALUES (?, ?, ?, ?, ?)`,
      entityName,
      rowId,
      tenant ?? "",
      check.field,
      uniqueKey(check.value)
    )
  );
}

export function referenceStatements(
  schema: JsonSchema,
  entityName: string,
  rowId: string,
  tenant: string | null,
  data: Record<string, unknown>
): Statement[] {
  const statements: Statement[] = [];
  for (const [field, def] of Object.entries(schema.kir.entities[entityName]?.fields ?? {})) {
    if (def.type !== "ref") continue;
    const value = data[field];
    if (value === null || value === undefined || typeof value === "object") continue;
    const target = String((def as { target?: string }).target ?? "");
    statements.push(
      guardStatement(
        "reference",
        `EXISTS (SELECT 1 FROM "_d1_rows" WHERE entity = ? AND id = ? AND tenant_id IS ?)`,
        [target, String(value), tenant]
      ),
      statement(
        `INSERT INTO "_d1_refs" (entity, row_id, field, target_entity, target_id, tenant_key) VALUES (?, ?, ?, ?, ?, ?)`,
        entityName,
        rowId,
        field,
        target,
        String(value),
        tenant ?? ""
      )
    );
  }
  return statements;
}

const CHILD_TABLES = ["_d1_fields", "_d1_unique", "_d1_refs"] as const;
const DECLARED = `(SELECT value FROM json_each(?))`;

export function childrenDeleteStatements(entityName: string, rowId: string): Statement[] {
  return CHILD_TABLES.map((table) => statement(`DELETE FROM "${table}" WHERE entity = ? AND row_id = ?`, entityName, rowId));
}

/** Clears what an update writes again: the declared fields only. */
export function declaredDeleteStatements(schema: JsonSchema, entityName: string, rowId: string): Statement[] {
  return CHILD_TABLES.map((table) =>
    statement(
      `DELETE FROM "${table}" WHERE entity = ? AND row_id = ? AND field IN ${DECLARED}`,
      entityName,
      rowId,
      schema.declared(entityName)
    )
  );
}

/**
 * The new data of a row, bound first, with the fields the model does not declare, bound second as the
 * declared ones. They stay as they are, so a model that declares them again finds their values.
 */
export const DATA_WITH_UNDECLARED = `json_patch(?, (
  SELECT json_group_object(key, json("_d1_rows".data -> fullkey)) FROM json_each("_d1_rows".data) WHERE key NOT IN ${DECLARED}
))`;

export function rowColumns(
  id: string,
  tenant: string | null,
  version: number,
  deleted: number,
  timestamps: { deletedAt: string | null; createdAt: string | null; updatedAt: string | null },
  by: { createdBy: string | null; updatedBy: string | null },
  data: Record<string, unknown>
): Record<string, unknown> {
  return {
    id,
    tenant_id: tenant,
    version,
    deleted,
    deleted_at: timestamps.deletedAt,
    created_at: timestamps.createdAt,
    updated_at: timestamps.updatedAt,
    created_by: by.createdBy,
    updated_by: by.updatedBy,
    data: JSON.stringify(data),
  };
}

export function insertRowStatement(entityName: string, row: Record<string, unknown>): Statement {
  return statement(
    `INSERT INTO "_d1_rows" (entity, id, tenant_id, version, deleted, deleted_at, created_at, updated_at,
       created_by, updated_by, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entityName,
    row.id,
    row.tenant_id,
    row.version,
    row.deleted,
    row.deleted_at,
    row.created_at,
    row.updated_at,
    row.created_by,
    row.updated_by,
    row.data
  );
}
