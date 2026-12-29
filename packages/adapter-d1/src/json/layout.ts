/**
 * The indexed-JSON layout: records live in metadata rows with a validated JSON value and
 * projected fields, so a dynamic entity needs no physical table per model.
 * License: Apache-2.0
 */

import type { KIRDocument } from "@kerangka/compiler";
import type { QueryFilter, QueryOptions, QueryResult } from "@kerangka/ports";
import type { D1DatabaseLike } from "../d1.js";
import type { DeleteOptions, ReadScope, RecordLayout, WriteOptions } from "../layout.js";
import type { WriteContext, WritePlan } from "../statements.js";
import { searchFields } from "../tables/query.js";
import { buildJsonList } from "./query.js";
import { JsonSchema } from "./schema.js";
import { planCreateJson, planDeleteJson, planUpdateJson } from "./writes.js";
import { uniqueKey } from "./values.js";

function wholeNumber(value: number, name: string): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number.`);
  return value;
}

export class JsonLayout implements RecordLayout {
  readonly mode = "json" as const;
  readonly schema: JsonSchema;

  constructor(
    readonly d1: D1DatabaseLike,
    readonly kir: KIRDocument
  ) {
    this.schema = new JsonSchema(d1, kir);
  }

  async initSchema(): Promise<void> {
    await this.schema.ready();
  }

  async ensureReady(): Promise<void> {
    await this.schema.ready();
  }

  keyOf(entityName: string): string {
    return this.schema.keyOf(entityName);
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
    await this.schema.ready();
    let sql = `SELECT * FROM "_d1_rows" WHERE entity = ? AND id = ?`;
    const params: unknown[] = [entityName, String(id)];
    if (scope.tenantId !== undefined) {
      sql += ` AND tenant_id = ?`;
      params.push(scope.tenantId);
    }
    if (!scope.includeSoftDeleted) sql += ` AND (deleted = 0 OR deleted IS NULL)`;
    const row = await this.d1.prepare(sql).bind(...params).first<Record<string, unknown>>();
    return row ? this.schema.decodeRow(entityName, row) : null;
  }

  async find(entityName: string, filter?: QueryFilter, options?: QueryOptions): Promise<QueryResult> {
    await this.schema.ready();
    const sql = buildJsonList(this.schema, entityName, filter, options);
    const page = sql.exact && options?.exactPage ? options.exactPage : options;
    const limit = page?.limit === undefined ? undefined : wholeNumber(page.limit, "limit");
    const offset = limit === undefined || page?.offset === undefined ? 0 : wholeNumber(page.offset, "offset");
    const select = limit === undefined ? sql.select : `${sql.select} LIMIT ? OFFSET ?`;
    const selectParams = limit === undefined ? sql.params : [...sql.params, limit, offset];
    const rows = (await this.d1.prepare(select).bind(...selectParams).all<Record<string, unknown>>()).results;
    let total = offset + rows.length;
    if (limit !== undefined && (rows.length >= limit || (rows.length === 0 && offset > 0))) {
      const counted = await this.d1.prepare(sql.count).bind(...sql.countParams).first<{ count: number }>();
      total = counted?.count ?? 0;
    }
    return {
      items: rows.map((row) => this.schema.decodeRow(entityName, row)),
      total,
      limit: page?.limit,
      offset: page?.offset,
      ...(sql.exact && options?.exactPage ? { exact: sql.exact } : {}),
    };
  }

  async listRows(entityName: string, scope: ReadScope = {}): Promise<Record<string, unknown>[]> {
    await this.schema.ready();
    const clauses = ["entity = ?"];
    const params: unknown[] = [entityName];
    if (scope.tenantId !== undefined) {
      clauses.push("tenant_id = ?");
      params.push(scope.tenantId);
    }
    if (!scope.includeSoftDeleted) clauses.push("(deleted = 0 OR deleted IS NULL)");
    const rows = await this.d1
      .prepare(`SELECT * FROM "_d1_rows" WHERE ${clauses.join(" AND ")}`)
      .bind(...params)
      .all<Record<string, unknown>>();
    return rows.results.map((row) => this.schema.decodeRow(entityName, row));
  }

  writeCreate(entityName: string, record: Record<string, unknown>, options?: WriteOptions): Promise<WritePlan> {
    return planCreateJson(this.schema, entityName, record, options);
  }

  writeUpdate(
    entityName: string,
    existing: Record<string, unknown>,
    id: string | number,
    patch: Record<string, unknown>,
    options?: WriteOptions
  ): Promise<WritePlan> {
    return planUpdateJson(this.schema, entityName, existing, id, patch, options);
  }

  writeDelete(
    entityName: string,
    existing: Record<string, unknown>,
    id: string | number,
    options?: DeleteOptions
  ): Promise<WritePlan> {
    return planDeleteJson(this.schema, entityName, existing, id, options);
  }

  checkField(entityName: string, property: string): void {
    this.schema.checkField(entityName, property);
  }

  propertyOf(column: string, entityName?: string): string | undefined {
    if (column === "id" && entityName) return this.schema.keyOf(entityName);
    return this.schema.propertyOf(column);
  }

  async conflictField(context: WriteContext): Promise<string | undefined> {
    await this.schema.ready();
    for (const check of context.unique ?? []) {
      if (check.value === null || check.value === undefined || typeof check.value === "object") continue;
      let sql = `SELECT 1 FROM "_d1_unique" WHERE entity = ? AND field = ? AND value_key = ?`;
      const params: unknown[] = [context.entityName, check.field, uniqueKey(check.value)];
      if (context.recordId !== undefined) {
        sql += ` AND row_id != ?`;
        params.push(String(context.recordId));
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
