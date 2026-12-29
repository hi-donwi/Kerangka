/**
 * SQL for listing records of the JSON layout. Equality filters, search and sort read the
 * indexed projection table; a filter on a field with no projected value matches nothing.
 * License: Apache-2.0
 */

import type { QueryFilter, QueryOptions } from "@kerangka/ports";
import { searchFields } from "../tables/query.js";
import { boundValue, compareColumn, projectValue } from "./values.js";
import type { JsonSchema } from "./schema.js";

export interface JsonListSql {
  select: string;
  count: string;
  params: unknown[];
  countParams: unknown[];
  exact: boolean;
}

const RUNTIME_COLUMNS: Readonly<Record<string, string>> = {
  tenantId: "r.tenant_id",
  tenant_id: "r.tenant_id",
  version: "r.version",
  deleted: "r.deleted",
  deletedAt: "r.deleted_at",
  deleted_at: "r.deleted_at",
  createdAt: "r.created_at",
  created_at: "r.created_at",
  updatedAt: "r.updated_at",
  updated_at: "r.updated_at",
  createdBy: "r.created_by",
  created_by: "r.created_by",
  updatedBy: "r.updated_by",
  updated_by: "r.updated_by",
};

function runtimeColumn(schema: JsonSchema, entityName: string, property: string): string | undefined {
  if (property === schema.keyOf(entityName) || property === "id") return "r.id";
  if (property === schema.tenantField()) return "r.tenant_id";
  return RUNTIME_COLUMNS[property];
}

function filterQuery(schema: JsonSchema, entityName: string, property: string): string | undefined {
  if (property === schema.keyOf(entityName) || property === "id") return "r.id";
  if (property === schema.tenantField()) return "r.tenant_id";
  return RUNTIME_COLUMNS[property];
}

function filterClauses(
  schema: JsonSchema,
  entityName: string,
  filter: QueryFilter | undefined,
  clauses: string[],
  params: unknown[]
): void {
  for (const [property, value] of Object.entries(filter ?? {})) {
    schema.checkField(entityName, property);
    if (value === null || value === undefined) {
      clauses.push("1 = 0");
      continue;
    }
    const direct = filterQuery(schema, entityName, property);
    if (direct !== undefined) {
      clauses.push(`${direct} = ?`);
      params.push(direct === "r.id" ? String(value) : typeof value === "boolean" ? (value ? 1 : 0) : value);
      continue;
    }
    const bound = boundValue(schema.fieldType(entityName, property), value);
    clauses.push(
      `EXISTS (SELECT 1 FROM "_d1_fields" f WHERE f.entity = ? AND f.row_id = r.id AND f.field = ? ` +
        `AND f.${compareColumn(schema.fieldType(entityName, property))} = ?)`
    );
    params.push(entityName, property, bound);
  }
}

function searchClause(
  schema: JsonSchema,
  entityName: string,
  search: string | undefined,
  unsearched: readonly string[] | undefined,
  clauses: string[],
  params: unknown[]
): void {
  const text = search?.trim();
  if (!text) return;
  const fields = searchFields(schema.kir, entityName, unsearched);
  if (fields.length === 0) return;
  const parts = fields.map((field) => {
    params.push(entityName, field, `%${text}%`);
    return `EXISTS (SELECT 1 FROM "_d1_fields" f WHERE f.entity = ? AND f.row_id = r.id AND f.field = ? AND f.value_text LIKE ?)`;
  });
  clauses.push(`(${parts.join(" OR ")})`);
}

function orderParts(
  schema: JsonSchema,
  entityName: string,
  sort: Record<string, "asc" | "desc"> | undefined,
  params: unknown[]
): string[] {
  const order: string[] = [];
  for (const [property, dir] of Object.entries(sort ?? {})) {
    const direction = String(dir).toLowerCase() === "desc" ? "DESC" : String(dir).toLowerCase() === "asc" ? "ASC" : undefined;
    if (!direction) throw new RangeError("A sort direction must be asc or desc.");
    schema.checkField(entityName, property);
    const direct = runtimeColumn(schema, entityName, property);
    if (direct !== undefined) {
      order.push(`${direct} ${direction}`);
      continue;
    }
    const column = compareColumn(schema.fieldType(entityName, property));
    params.push(entityName, property);
    order.push(
      `(SELECT f.${column} FROM "_d1_fields" f WHERE f.entity = ? AND f.row_id = r.id AND f.field = ?) ${direction}`
    );
  }
  return order;
}

export function buildJsonList(
  schema: JsonSchema,
  entityName: string,
  filter: QueryFilter | undefined,
  options: QueryOptions | undefined
): JsonListSql {
  const clauses = ["r.entity = ?"];
  const params: unknown[] = [entityName];
  if (options?.tenantId !== undefined) {
    clauses.push("r.tenant_id = ?");
    params.push(options.tenantId);
  }
  if (!options?.includeSoftDeleted) clauses.push("(r.deleted = 0 OR r.deleted IS NULL)");
  filterClauses(schema, entityName, filter, clauses, params);
  const exact = options?.where === undefined;
  searchClause(schema, entityName, options?.search, options?.unsearched, clauses, params);
  const where = ` WHERE ${clauses.join(" AND ")}`;
  const countParams = [...params];
  const order = [...orderParts(schema, entityName, options?.sort, params), "r.id ASC"];
  return {
    select: `SELECT r.* FROM "_d1_rows" r${where} ORDER BY ${order.join(", ")}`,
    count: `SELECT COUNT(*) AS count FROM "_d1_rows" r${where}`,
    params,
    countParams,
    exact,
  };
}

export { projectValue };
