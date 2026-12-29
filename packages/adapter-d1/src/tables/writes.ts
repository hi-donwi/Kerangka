/**
 * Builds the statements of a write on a physical table, including the guard that stops a
 * condition that no longer holds from committing silently.
 * License: Apache-2.0
 */

import { quoteIdentifier, toSnakeCase, type KIRDocument } from "@kerangka/compiler";
import type { DeleteOptions, WriteOptions } from "../layout.js";
import { guardStatement } from "../shared-tables.js";
import { statement, type Statement, type UniqueCheck, type WritePlan } from "../statements.js";
import { OP_COLUMN, type TableSchema } from "./schema.js";

function uniqueChecks(schema: TableSchema, kir: KIRDocument | undefined, entityName: string, values: Record<string, unknown>): UniqueCheck[] {
  const checks: UniqueCheck[] = [];
  for (const [field, def] of Object.entries(kir?.entities?.[entityName]?.fields ?? {})) {
    const value = values[field];
    if (def.unique && value !== undefined && value !== null) checks.push({ field, value });
  }
  return checks;
}

function dropTenant(schema: TableSchema, values: Record<string, unknown>): void {
  const tenantCol = schema.getTenantColumn();
  for (const key of Object.keys(values)) {
    if (key === "tenantId" || toSnakeCase(key) === tenantCol) delete values[key];
  }
}

export async function planCreate(
  schema: TableSchema,
  kir: KIRDocument | undefined,
  entityName: string,
  record: Record<string, unknown>,
  options?: WriteOptions
): Promise<WritePlan> {
  const pkProp = kir?.entities?.[entityName]?.key ?? "id";
  const pkCol = schema.getPkColumn(entityName);
  const data: Record<string, unknown> = { ...record };
  if (!data[pkProp] && !data[pkCol] && !data.id) data[pkProp] = crypto.randomUUID();
  if (options?.tenantId) {
    dropTenant(schema, data);
    data[schema.getTenantColumn()] = options.tenantId;
  }
  if (data.version === undefined) data.version = 1;
  if (options?.actor?.id) {
    data.createdBy = options.actor.id;
    data.updatedBy = options.actor.id;
  }
  await schema.ensureTable(entityName, data);
  const table = toSnakeCase(entityName);
  const cols: string[] = [];
  const placeholders: string[] = [];
  const values: unknown[] = [];
  const taken = new Set<string>();
  for (const [property, value] of Object.entries(data)) {
    const column = schema.writeColumn(entityName, property);
    if (taken.has(column)) continue;
    taken.add(column);
    cols.push(quoteIdentifier(column));
    placeholders.push("?");
    values.push(schema.serializeField(entityName, property, value));
  }
  const id = (data[pkProp] ?? data[pkCol] ?? data.id) as string | number;
  const insert = statement(
    `INSERT INTO ${quoteIdentifier(table)} (${cols.join(", ")}) VALUES (${placeholders.join(", ")})`,
    ...values
  );
  return {
    statements: [insert],
    record: schema.publicRecord(entityName, data),
    context: { entityName, recordId: id, unique: uniqueChecks(schema, kir, entityName, data) },
  };
}

export async function planUpdate(
  schema: TableSchema,
  kir: KIRDocument | undefined,
  entityName: string,
  existing: Record<string, unknown>,
  id: string | number,
  patch: Record<string, unknown>,
  options?: WriteOptions
): Promise<WritePlan> {
  const table = toSnakeCase(entityName);
  const pkCol = schema.getPkColumn(entityName);
  const changes: Record<string, unknown> = { ...patch };
  if (options?.tenantId) dropTenant(schema, changes);
  await schema.ensureRuntimeColumns(table);
  await schema.addMissingColumns(entityName, table, changes);
  await schema.ensureUniqueIndexes(entityName);
  const columns = await schema.refreshColumns(table);
  const counted = columns?.get("version")?.numeric ?? false;
  const token = crypto.randomUUID();
  const assigned = new Set<string>(counted ? ["version"] : []);
  if (columns?.has("updated_at")) assigned.add("updated_at");
  if (options?.actor?.id && columns?.has("updated_by")) assigned.add("updated_by");
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [property, value] of Object.entries(changes)) {
    const column = schema.writeColumn(entityName, property);
    if (column === pkCol || assigned.has(column)) continue;
    sets.push(`${quoteIdentifier(column)} = ?`);
    values.push(schema.serializeField(entityName, property, value));
  }
  if (assigned.has("updated_at")) sets.push(`"updated_at" = datetime('now')`);
  if (assigned.has("updated_by")) {
    sets.push(`"updated_by" = ?`);
    values.push(options!.actor!.id);
  }
  if (counted) sets.push(`"version" = COALESCE("version", 1) + 1`);
  sets.push(`${quoteIdentifier(OP_COLUMN)} = ?`);
  values.push(token);
  let sql = `UPDATE ${quoteIdentifier(table)} SET ${sets.join(", ")} WHERE ${quoteIdentifier(pkCol)} = ?`;
  values.push(id);
  const tenantCol = schema.getTenantColumn();
  if (options?.tenantId && columns?.has(tenantCol)) {
    sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
    values.push(options.tenantId);
  }
  if (counted && options?.expectedVersion !== undefined) {
    sql += ` AND COALESCE("version", 1) = ?`;
    values.push(options.expectedVersion);
  }
  const guard = guardStatement(
    options?.expectedVersion !== undefined ? "version" : "exists",
    `EXISTS (SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(pkCol)} = ? AND ${quoteIdentifier(OP_COLUMN)} = ?)`,
    [id, token]
  );
  const newVersion = counted ? Number(existing.version ?? 1) + 1 : existing.version;
  const merged: Record<string, unknown> = { ...existing, ...changes };
  if (counted) merged.version = newVersion;
  if (options?.actor?.id && columns?.has("updated_by")) merged.updatedBy = options.actor.id;
  return {
    statements: [statement(sql, ...values), guard],
    record: schema.publicRecord(entityName, merged),
    context: {
      entityName,
      recordId: id,
      expectedVersion: options?.expectedVersion,
      unique: uniqueChecks(schema, kir, entityName, changes),
    },
  };
}

function softDeletePlan(
  schema: TableSchema,
  entityName: string,
  existing: Record<string, unknown>,
  id: string | number,
  columns: ReadonlyMap<string, { numeric: boolean; notNull: boolean }> | undefined,
  options: DeleteOptions,
  token: string
): WritePlan {
  const table = toSnakeCase(entityName);
  const pkCol = schema.getPkColumn(entityName);
  const counted = columns?.get("version")?.numeric ?? false;
  const sets = [`"deleted" = 1`, `"deleted_at" = datetime('now')`, `${quoteIdentifier(OP_COLUMN)} = ?`];
  const params: unknown[] = [token];
  if (options.actor?.id && columns?.has("updated_by")) {
    sets.push(`"updated_by" = ?`);
    params.push(options.actor.id);
  }
  params.push(id);
  let sql = `UPDATE ${quoteIdentifier(table)} SET ${sets.join(", ")} WHERE ${quoteIdentifier(pkCol)} = ?`;
  const tenantCol = schema.getTenantColumn();
  if (options.tenantId && columns?.has(tenantCol)) {
    sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
    params.push(options.tenantId);
  }
  if (counted && options.expectedVersion !== undefined) {
    sql += ` AND COALESCE("version", 1) = ?`;
    params.push(options.expectedVersion);
  }
  const guard = guardStatement(
    options.expectedVersion !== undefined ? "version" : "exists",
    `EXISTS (SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(pkCol)} = ? AND ${quoteIdentifier(OP_COLUMN)} = ?)`,
    [id, token]
  );
  const record = schema.publicRecord(entityName, {
    ...existing,
    deleted: 1,
    deletedAt: new Date().toISOString(),
    ...(options.actor?.id ? { updatedBy: options.actor.id } : {}),
  });
  return {
    statements: [statement(sql, ...params), guard],
    record,
    context: { entityName, recordId: id, expectedVersion: options.expectedVersion, referenceKind: "in-use" },
  };
}

function hardDeletePlan(
  schema: TableSchema,
  entityName: string,
  id: string | number,
  columns: ReadonlyMap<string, { numeric: boolean; notNull: boolean }> | undefined,
  options: DeleteOptions
): WritePlan {
  const table = toSnakeCase(entityName);
  const pkCol = schema.getPkColumn(entityName);
  const counted = columns?.get("version")?.numeric ?? false;
  let sql = `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(pkCol)} = ?`;
  const params: unknown[] = [id];
  const tenantCol = schema.getTenantColumn();
  if (options.tenantId && columns?.has(tenantCol)) {
    sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
    params.push(options.tenantId);
  }
  if (counted && options.expectedVersion !== undefined) {
    sql += ` AND COALESCE("version", 1) = ?`;
    params.push(options.expectedVersion);
  }
  const statements: Statement[] = [statement(sql, ...params)];
  if (options.expectedVersion !== undefined) {
    const tenantFilter = options.tenantId && columns?.has(tenantCol) ? ` AND ${quoteIdentifier(tenantCol)} = ?` : "";
    statements.push(
      guardStatement(
        "version",
        `NOT EXISTS (SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(pkCol)} = ?${tenantFilter})`,
        options.tenantId && columns?.has(tenantCol) ? [id, options.tenantId] : [id]
      )
    );
  }
  return {
    statements,
    record: null,
    removed: true,
    context: { entityName, recordId: id, expectedVersion: options.expectedVersion, referenceKind: "in-use" },
  };
}

export async function planDelete(
  schema: TableSchema,
  entityName: string,
  existing: Record<string, unknown>,
  id: string | number,
  options?: DeleteOptions
): Promise<WritePlan> {
  const table = toSnakeCase(entityName);
  if (options?.soft) await schema.ensureRuntimeColumns(table);
  const columns = await schema.refreshColumns(table);
  return options?.soft
    ? softDeletePlan(schema, entityName, existing, id, columns, options, crypto.randomUUID())
    : hardDeletePlan(schema, entityName, id, columns, options ?? {});
}
