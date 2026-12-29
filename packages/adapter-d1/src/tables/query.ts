/**
 * SQL for listing records of a physical table, with the predicate pushdown shared with the
 * other SQL stores.
 * License: Apache-2.0
 */

import { quoteIdentifier, toSnakeCase, type KIRDocument } from "@kerangka/compiler";
import { planPredicate, predicateSql, type PredicatePlan, type QueryFilter, type QueryOptions } from "@kerangka/ports";
import type { TableColumn, TableSchema } from "./schema.js";

const TEXT_TYPES = new Set(["string", "text", "email", "enum", "ref", "uuid", "date", "datetime", "instant", "time"]);
const SORT_DIRECTIONS: Readonly<Record<string, string>> = { asc: "ASC", desc: "DESC" };

export interface WhereParts {
  clauses: string[];
  params: unknown[];
}

function tenantClause(
  schema: TableSchema,
  table: string,
  columns: ReadonlyMap<string, TableColumn>,
  options: QueryOptions | undefined,
  parts: WhereParts
): void {
  const tenantCol = schema.getTenantColumn();
  if (options?.tenantId && columns.has(tenantCol)) {
    parts.clauses.push(`${quoteIdentifier(tenantCol)} = ?`);
    parts.params.push(options.tenantId);
  }
}

function softDeleteClause(
  columns: ReadonlyMap<string, TableColumn>,
  includeSoftDeleted: boolean | undefined,
  parts: WhereParts
): void {
  if (!includeSoftDeleted && columns.has("deleted")) parts.clauses.push(`("deleted" = 0 OR "deleted" IS NULL)`);
}

function filterClauses(
  schema: TableSchema,
  entityName: string,
  filter: QueryFilter | undefined,
  columns: ReadonlyMap<string, TableColumn>,
  parts: WhereParts
): void {
  if (!filter) return;
  for (const [property, value] of Object.entries(filter)) {
    const column = schema.readColumn(entityName, property, columns);
    if (column === undefined) {
      parts.clauses.push("1 = 0");
      continue;
    }
    parts.clauses.push(`${column} = ?`);
    parts.params.push(schema.serializeValue(value));
  }
}

function pushdownClauses(
  schema: TableSchema,
  kir: KIRDocument | undefined,
  entityName: string,
  where: unknown,
  columns: ReadonlyMap<string, TableColumn>,
  parts: WhereParts
): boolean {
  const fields = kir?.entities?.[entityName]?.fields ?? {};
  const columnOfField = (field: string) => quoteIdentifier(toSnakeCase(field));
  const { predicate, exact }: PredicatePlan = planPredicate(kir?.entities?.[entityName], where, (field) => {
    const { type, target = "" } = fields[field]!;
    if (type === "ref" && kir?.entities[target]?.embedded) return false;
    return columns.get(toSnakeCase(field))?.numeric === !TEXT_TYPES.has(type);
  });
  const sql = predicateSql(predicate, {
    column: columnOfField,
    parameter: (value) => {
      parts.params.push(schema.serializeValue(value));
      return "?";
    },
    neverNull: (field) => columns.get(toSnakeCase(field))?.notNull ?? false,
  });
  if (sql !== undefined) parts.clauses.push(sql);
  return exact;
}

function searchFields(kir: KIRDocument | undefined, entityName: string, unsearched?: readonly string[]): string[] {
  const entity = kir?.entities?.[entityName];
  const fields = Object.entries(entity?.fields ?? {})
    .filter(([, field]) => ["string", "text", "enum", "ref"].includes(String((field as { type?: unknown }).type)))
    .map(([field]) => field)
    .filter((field) => !unsearched?.includes(field));
  if (entity?.key && !fields.includes(entity.key)) fields.push(entity.key);
  return fields;
}

function searchClause(
  kir: KIRDocument | undefined,
  entityName: string,
  search: string | undefined,
  unsearched: readonly string[] | undefined,
  parts: WhereParts
): void {
  const text = search?.trim();
  if (!text) return;
  const fields = searchFields(kir, entityName, unsearched);
  if (fields.length === 0) return;
  parts.params.push(...fields.map(() => `%${text}%`));
  parts.clauses.push(`(${fields.map((field) => `${quoteIdentifier(toSnakeCase(field))} LIKE ?`).join(" OR ")})`);
}

function orderClauses(
  schema: TableSchema,
  entityName: string,
  sort: Record<string, "asc" | "desc"> | undefined,
  columns: ReadonlyMap<string, TableColumn>
): string[] {
  const order: string[] = [];
  for (const [property, dir] of Object.entries(sort ?? {})) {
    const direction = SORT_DIRECTIONS[String(dir).toLowerCase()];
    if (!direction) throw new RangeError("A sort direction must be asc or desc.");
    const column = schema.readColumn(entityName, property, columns);
    if (column !== undefined) order.push(`${column} ${direction}`);
  }
  return order;
}

export interface ListSql {
  select: string;
  count: string;
  params: unknown[];
  exact: boolean;
}

/** The SELECT and COUNT statements for a list. `where` narrows only when that is exact. */
export function buildListSql(
  schema: TableSchema,
  kir: KIRDocument | undefined,
  entityName: string,
  columns: ReadonlyMap<string, TableColumn>,
  filter: QueryFilter | undefined,
  options: QueryOptions | undefined
): ListSql {
  const table = toSnakeCase(entityName);
  const parts: WhereParts = { clauses: [], params: [] };
  tenantClause(schema, table, columns, options, parts);
  softDeleteClause(columns, options?.includeSoftDeleted, parts);
  filterClauses(schema, entityName, filter, columns, parts);
  const exact = options?.where === undefined
    ? true
    : pushdownClauses(schema, kir, entityName, options.where, columns, parts);
  searchClause(kir, entityName, options?.search, options?.unsearched, parts);
  const where = parts.clauses.length > 0 ? ` WHERE ${parts.clauses.join(" AND ")}` : "";
  const order = [...orderClauses(schema, entityName, options?.sort, columns), "rowid"];
  return {
    select: `SELECT * FROM ${quoteIdentifier(table)}${where} ORDER BY ${order.join(", ")}`,
    count: `SELECT COUNT(*) AS count FROM ${quoteIdentifier(table)}${where}`,
    params: parts.params,
    exact,
  };
}

export { searchFields };
