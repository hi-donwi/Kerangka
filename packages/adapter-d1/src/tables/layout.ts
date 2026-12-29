/**
 * The physical-table layout: one table per entity, with the DDL and column names of the
 * compiler. Reads and writes use the same SQL the SQLite adapter uses.
 * License: Apache-2.0
 */

import { columnOf, quoteIdentifier, toSnakeCase, type KIRDocument } from "@kerangka/compiler";
import type { QueryFilter, QueryOptions, QueryResult } from "@kerangka/ports";
import type { D1DatabaseLike } from "../d1.js";
import type { DeleteOptions, ReadScope, RecordLayout, WriteOptions } from "../layout.js";
import type { WriteContext, WritePlan } from "../statements.js";
import { buildListSql, searchFields } from "./query.js";
import { TableSchema } from "./schema.js";
import { planCreate, planDelete, planUpdate } from "./writes.js";

function wholeNumber(value: number, name: string): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number.`);
  return value;
}

export class TableLayout implements RecordLayout {
  readonly mode = "tables" as const;
  readonly schema: TableSchema;

  constructor(
    readonly d1: D1DatabaseLike,
    readonly kir?: KIRDocument
  ) {
    this.schema = new TableSchema(d1, kir);
  }

  async initSchema(): Promise<void> {
    await this.schema.initSchema();
  }

  async ensureReady(entityName: string, record?: Record<string, unknown>): Promise<void> {
    if (record) await this.schema.ensureTable(entityName, record);
  }

  keyOf(entityName: string): string {
    return this.kir?.entities?.[entityName]?.key ?? "id";
  }

  tenantField(): string {
    return this.schema.tenantField();
  }

  visible(record: Record<string, unknown>, scope: ReadScope = {}): boolean {
    if (scope.tenantId !== undefined && record[this.tenantField()] !== scope.tenantId) return false;
    if (!scope.includeSoftDeleted && record.deleted) return false;
    return true;
  }

  async read(entityName: string, id: string | number, scope: ReadScope = {}): Promise<Record<string, unknown> | null> {
    const table = toSnakeCase(entityName);
    const columns = await this.schema.tableColumns(table);
    if (!columns) return null;
    const pkCol = this.schema.getPkColumn(entityName);
    const tenantCol = this.schema.getTenantColumn();
    let sql = `SELECT * FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(pkCol)} = ?`;
    const params: unknown[] = [id];
    if (scope.tenantId && columns.has(tenantCol)) {
      sql += ` AND ${quoteIdentifier(tenantCol)} = ?`;
      params.push(scope.tenantId);
    }
    if (!scope.includeSoftDeleted && columns.has("deleted")) sql += ` AND ("deleted" = 0 OR "deleted" IS NULL)`;
    const row = await this.d1.prepare(sql).bind(...params).first<Record<string, unknown>>();
    return row ? this.schema.deserializeRow(entityName, row) : null;
  }

  async find(entityName: string, filter?: QueryFilter, options?: QueryOptions): Promise<QueryResult> {
    const table = toSnakeCase(entityName);
    const columns = await this.schema.tableColumns(table);
    if (!columns) return { items: [], total: 0, limit: options?.limit, offset: options?.offset };
    const sql = buildListSql(this.schema, this.kir, entityName, columns, filter, options);
    const page = sql.exact && options?.exactPage ? options.exactPage : options;
    const limit = page?.limit === undefined ? undefined : wholeNumber(page.limit, "limit");
    const offset = limit === undefined || page?.offset === undefined ? 0 : wholeNumber(page.offset, "offset");
    const select = limit === undefined ? sql.select : `${sql.select} LIMIT ? OFFSET ?`;
    const selectParams = limit === undefined ? sql.params : [...sql.params, limit, offset];
    const rows = (await this.d1.prepare(select).bind(...selectParams).all<Record<string, unknown>>()).results;
    let total = offset + rows.length;
    if (limit !== undefined && (rows.length >= limit || (rows.length === 0 && offset > 0))) {
      const counted = await this.d1.prepare(sql.count).bind(...sql.params).first<{ count: number }>();
      total = counted?.count ?? 0;
    }
    return {
      items: rows.map((row) => this.schema.deserializeRow(entityName, row)),
      total,
      limit: page?.limit,
      offset: page?.offset,
      ...(sql.exact && options?.exactPage ? { exact: sql.exact } : {}),
    };
  }

  async listRows(entityName: string, scope: ReadScope = {}): Promise<Record<string, unknown>[]> {
    const table = toSnakeCase(entityName);
    const columns = await this.schema.tableColumns(table);
    if (!columns) return [];
    const clauses: string[] = [];
    const params: unknown[] = [];
    const tenantCol = this.schema.getTenantColumn();
    if (scope.tenantId !== undefined && columns.has(tenantCol)) {
      clauses.push(`${quoteIdentifier(tenantCol)} = ?`);
      params.push(scope.tenantId);
    }
    if (!scope.includeSoftDeleted && columns.has("deleted")) clauses.push(`("deleted" = 0 OR "deleted" IS NULL)`);
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.d1.prepare(`SELECT * FROM ${quoteIdentifier(table)}${where}`).bind(...params).all<Record<string, unknown>>();
    return rows.results.map((row) => this.schema.deserializeRow(entityName, row));
  }

  writeCreate(entityName: string, record: Record<string, unknown>, options?: WriteOptions): Promise<WritePlan> {
    return planCreate(this.schema, this.kir, entityName, record, options);
  }

  writeUpdate(
    entityName: string,
    existing: Record<string, unknown>,
    id: string | number,
    patch: Record<string, unknown>,
    options?: WriteOptions
  ): Promise<WritePlan> {
    return planUpdate(this.schema, this.kir, entityName, existing, id, patch, options);
  }

  writeDelete(
    entityName: string,
    existing: Record<string, unknown>,
    id: string | number,
    options?: DeleteOptions
  ): Promise<WritePlan> {
    return planDelete(this.schema, entityName, existing, id, options);
  }

  checkField(entityName: string, property: string): void {
    this.schema.checkField(entityName, property);
  }

  propertyOf(column: string, entityName?: string): string | undefined {
    if (column === "_kerangka_op") return undefined;
    if (column === "id" && entityName) return this.schema.propertyOf(column) ?? this.keyOf(entityName);
    return this.schema.propertyOf(column);
  }

  async conflictField(context: WriteContext): Promise<string | undefined> {
    const table = toSnakeCase(context.entityName);
    const columns = await this.schema.tableColumns(table);
    if (!columns) return undefined;
    const pkCol = this.schema.getPkColumn(context.entityName);
    for (const check of context.unique ?? []) {
      if (check.value === undefined || check.value === null || typeof check.value === "object") continue;
      const column = columnOf(this.kir, context.entityName, check.field);
      if (!column || !columns.has(column)) continue;
      let sql = `SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = ?`;
      const params: unknown[] = [this.schema.serializeValue(check.value)];
      if (context.recordId !== undefined) {
        sql += ` AND ${quoteIdentifier(pkCol)} != ?`;
        params.push(context.recordId);
      }
      const found = await this.d1.prepare(`${sql} LIMIT 1`).bind(...params).first();
      if (found) return check.field;
    }
    return undefined;
  }

  searchFields(entityName: string, unsearched?: readonly string[]): string[] {
    return searchFields(this.kir, entityName, unsearched);
  }
}
