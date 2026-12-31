/**
 * Builds the statements of a write in the JSON layout: the metadata row, its indexed
 * projections, unique values and references, with guards that abort on a lost condition.
 * License: Apache-2.0
 */

import type { DeleteOptions, WriteOptions } from "../layout.js";
import { guardStatement } from "../shared-tables.js";
import { statement, type Statement, type WritePlan } from "../statements.js";
import type { JsonSchema } from "./schema.js";
import {
  childrenDeleteStatements,
  DATA_WITH_UNDECLARED,
  declaredDeleteStatements,
  insertRowStatement,
  projectedStatements,
  referenceStatements,
  rowColumns,
  uniqueChecksOf,
  uniqueStatements,
} from "./statements.js";

function rowGuard(schema: JsonSchema, entityName: string, id: string | number, token: string, expectedVersion?: number): Statement {
  return guardStatement(
    expectedVersion !== undefined ? "version" : "exists",
    `EXISTS (SELECT 1 FROM "_d1_rows" WHERE entity = ? AND id = ? AND _kerangka_op = ?)`,
    [entityName, String(id), token]
  );
}

export async function planCreateJson(
  schema: JsonSchema,
  entityName: string,
  record: Record<string, unknown>,
  options?: WriteOptions
): Promise<WritePlan> {
  await schema.ready();
  const { fields, runtime } = schema.splitRecord(entityName, record);
  const keyProp = schema.keyOf(entityName);
  const id = String(fields[keyProp] ?? runtime.id ?? crypto.randomUUID());
  fields[keyProp] = id;
  const tenant = options?.tenantId ?? (runtime.tenantId === undefined ? null : String(runtime.tenantId));
  const now = new Date().toISOString();
  const actor = options?.actor?.id ?? null;
  const row = rowColumns(
    id,
    tenant,
    1,
    0,
    { deletedAt: null, createdAt: now, updatedAt: now },
    { createdBy: actor, updatedBy: actor },
    fields
  );
  return {
    statements: [
      insertRowStatement(entityName, row),
      ...projectedStatements(schema, entityName, id, fields),
      ...uniqueStatements(schema, entityName, id, tenant, fields),
      ...referenceStatements(schema, entityName, id, tenant, fields),
    ],
    record: schema.decodeRow(entityName, row),
    context: { entityName, recordId: id, unique: uniqueChecksOf(schema, entityName, fields) },
  };
}

export async function planUpdateJson(
  schema: JsonSchema,
  entityName: string,
  existing: Record<string, unknown>,
  id: string | number,
  patch: Record<string, unknown>,
  options?: WriteOptions
): Promise<WritePlan> {
  await schema.ready();
  const keyProp = schema.keyOf(entityName);
  const { fields: patchFields, runtime } = schema.splitRecord(entityName, patch);
  delete patchFields[keyProp];
  const data = { ...schema.dataOf(entityName, existing), ...patchFields };
  data[keyProp] = String(id);
  const token = crypto.randomUUID();
  const now = new Date().toISOString();
  const updatedBy = (options?.actor?.id ?? existing.updated_by ?? null) as string | null;
  const tenant = options?.tenantId ?? ((existing[schema.tenantField()] as string | null) ?? null);
  const newVersion = Number(existing.version ?? 1) + 1;
  const sets = [`data = ${DATA_WITH_UNDECLARED}`, `version = ?`, `updated_at = ?`, `updated_by = ?`, `_kerangka_op = ?`];
  const params: unknown[] = [JSON.stringify(data), schema.declared(entityName), newVersion, now, updatedBy, token];
  const deleted = runtime.deleted === undefined ? Number(existing.deleted ?? 0) : Number(Boolean(runtime.deleted));
  if (runtime.deleted !== undefined) {
    sets.push(`deleted = ?`);
    params.push(deleted);
  }
  params.push(entityName, String(id));
  let sql = `UPDATE "_d1_rows" SET ${sets.join(", ")} WHERE entity = ? AND id = ?`;
  if (options?.tenantId) {
    sql += ` AND tenant_id = ?`;
    params.push(options.tenantId);
  }
  if (options?.expectedVersion !== undefined) {
    sql += ` AND version = ?`;
    params.push(options.expectedVersion);
  }
  const row = rowColumns(
    String(id),
    tenant,
    newVersion,
    deleted,
    {
      deletedAt: (existing.deleted_at as string | null) ?? null,
      createdAt: (existing.created_at as string | null) ?? null,
      updatedAt: now,
    },
    { createdBy: (existing.created_by as string | null) ?? null, updatedBy },
    data
  );
  return {
    statements: [
      statement(sql, ...params),
      rowGuard(schema, entityName, id, token, options?.expectedVersion),
      ...declaredDeleteStatements(schema, entityName, String(id)),
      ...projectedStatements(schema, entityName, String(id), data),
      ...uniqueStatements(schema, entityName, String(id), tenant, data),
      ...referenceStatements(schema, entityName, String(id), tenant, data),
    ],
    record: schema.decodeRow(entityName, row),
    context: {
      entityName,
      recordId: id,
      expectedVersion: options?.expectedVersion,
      unique: uniqueChecksOf(schema, entityName, data),
    },
  };
}

function softDeleteJson(
  schema: JsonSchema,
  entityName: string,
  existing: Record<string, unknown>,
  id: string | number,
  options: DeleteOptions,
  token: string
): WritePlan {
  const now = new Date().toISOString();
  const params: unknown[] = [now, token];
  let sql = `UPDATE "_d1_rows" SET deleted = 1, deleted_at = ?, _kerangka_op = ?`;
  if (options.actor?.id) {
    sql += `, updated_by = ?`;
    params.push(options.actor.id);
  }
  sql += ` WHERE entity = ? AND id = ?`;
  params.push(entityName, String(id));
  if (options.tenantId) {
    sql += ` AND tenant_id = ?`;
    params.push(options.tenantId);
  }
  if (options.expectedVersion !== undefined) {
    sql += ` AND version = ?`;
    params.push(options.expectedVersion);
  }
  const row = rowColumns(
    String(id),
    (existing[schema.tenantField()] as string | null) ?? null,
    Number(existing.version ?? 1),
    1,
    {
      deletedAt: now,
      createdAt: (existing.created_at as string | null) ?? null,
      updatedAt: (existing.updated_at as string | null) ?? null,
    },
    {
      createdBy: (existing.created_by as string | null) ?? null,
      updatedBy: (options.actor?.id ?? existing.updated_by ?? null) as string | null,
    },
    schema.dataOf(entityName, existing)
  );
  return {
    statements: [statement(sql, ...params), rowGuard(schema, entityName, id, token, options.expectedVersion)],
    record: schema.decodeRow(entityName, row),
    context: { entityName, recordId: id, expectedVersion: options.expectedVersion, referenceKind: "in-use" },
  };
}

function hardDeleteJson(
  schema: JsonSchema,
  entityName: string,
  existing: Record<string, unknown>,
  id: string | number,
  options: DeleteOptions
): WritePlan {
  let sql = `DELETE FROM "_d1_rows" WHERE entity = ? AND id = ?`;
  const params: unknown[] = [entityName, String(id)];
  if (options.tenantId) {
    sql += ` AND tenant_id = ?`;
    params.push(options.tenantId);
  }
  if (options.expectedVersion !== undefined) {
    sql += ` AND version = ?`;
    params.push(options.expectedVersion);
  }
  const statements: Statement[] = [statement(sql, ...params)];
  if (options.expectedVersion !== undefined) {
    statements.push(
      guardStatement("version", `NOT EXISTS (SELECT 1 FROM "_d1_rows" WHERE entity = ? AND id = ?)`, [
        entityName,
        String(id),
      ])
    );
  }
  statements.push(...childrenDeleteStatements(entityName, String(id)));
  const tenantKey = ((existing[schema.tenantField()] as string | null) ?? "") as string;
  statements.push(
    guardStatement(
      "reference",
      `NOT EXISTS (SELECT 1 FROM "_d1_refs" WHERE target_entity = ? AND target_id = ? AND tenant_key = ?)`,
      [entityName, String(id), tenantKey]
    )
  );
  return {
    statements,
    record: null,
    removed: true,
    context: { entityName, recordId: id, expectedVersion: options.expectedVersion, referenceKind: "in-use" },
  };
}

export async function planDeleteJson(
  schema: JsonSchema,
  entityName: string,
  existing: Record<string, unknown>,
  id: string | number,
  options?: DeleteOptions
): Promise<WritePlan> {
  await schema.ready();
  return options?.soft
    ? softDeleteJson(schema, entityName, existing, id, options, crypto.randomUUID())
    : hardDeleteJson(schema, entityName, existing, id, options ?? {});
}
