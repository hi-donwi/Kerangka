/**
 * The metadata table and the projection, unique and reference tables of the JSON layout.
 * A record lives as one JSON value, so a dynamic entity never needs a physical table or more
 * than the 100 columns D1 allows. Values of indexed fields are projected beside it.
 * License: Apache-2.0
 */

import { STORE_OWNED_FIELDS, toSnakeCase, type KIRDocument } from "@kerangka/compiler";
import { UnknownFieldError } from "@kerangka/ports";
import type { D1DatabaseLike } from "../d1.js";
import { execSqlScript } from "../ddl.js";

export const JSON_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS "_d1_rows" (
  entity TEXT NOT NULL,
  id TEXT NOT NULL,
  tenant_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  created_at TEXT,
  updated_at TEXT,
  created_by TEXT,
  updated_by TEXT,
  _kerangka_op TEXT,
  data TEXT NOT NULL,
  PRIMARY KEY (entity, id)
);
CREATE INDEX IF NOT EXISTS "_d1_rows_tenant" ON "_d1_rows" (entity, tenant_id);
CREATE TABLE IF NOT EXISTS "_d1_fields" (
  entity TEXT NOT NULL,
  row_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value_text TEXT,
  value_num REAL,
  PRIMARY KEY (entity, row_id, field)
);
CREATE INDEX IF NOT EXISTS "_d1_fields_text" ON "_d1_fields" (entity, field, value_text, row_id);
CREATE INDEX IF NOT EXISTS "_d1_fields_num" ON "_d1_fields" (entity, field, value_num, row_id);
CREATE TABLE IF NOT EXISTS "_d1_unique" (
  entity TEXT NOT NULL,
  row_id TEXT NOT NULL,
  tenant_key TEXT NOT NULL,
  field TEXT NOT NULL,
  value_key TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "_d1_unique_value" ON "_d1_unique" (entity, tenant_key, field, value_key);
CREATE INDEX IF NOT EXISTS "_d1_unique_row" ON "_d1_unique" (entity, row_id);
CREATE TABLE IF NOT EXISTS "_d1_refs" (
  entity TEXT NOT NULL,
  row_id TEXT NOT NULL,
  field TEXT NOT NULL,
  target_entity TEXT NOT NULL,
  target_id TEXT NOT NULL,
  tenant_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "_d1_refs_target" ON "_d1_refs" (target_entity, target_id);
CREATE INDEX IF NOT EXISTS "_d1_refs_row" ON "_d1_refs" (entity, row_id);
`;

const RUNTIME_KEYS: Readonly<Record<string, string>> = {
  version: "version",
  deleted: "deleted",
  deletedAt: "deletedAt",
  deleted_at: "deletedAt",
  createdAt: "createdAt",
  created_at: "createdAt",
  updatedAt: "updatedAt",
  updated_at: "updatedAt",
  createdBy: "createdBy",
  created_by: "createdBy",
  updatedBy: "updatedBy",
  updated_by: "updatedBy",
};

export interface JsonRow {
  id: string;
  tenantId: string | null;
  version: number;
  deleted: number;
  deletedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  data: Record<string, unknown>;
}

export interface SplitRecord {
  fields: Record<string, unknown>;
  runtime: Record<string, unknown>;
}

export class JsonSchema {
  private readyPromise?: Promise<void>;

  constructor(
    readonly d1: D1DatabaseLike,
    readonly kir: KIRDocument
  ) {}

  ready(): Promise<void> {
    this.readyPromise ??= execSqlScript(this.d1, JSON_TABLES_DDL);
    return this.readyPromise;
  }

  keyOf(entityName: string): string {
    return this.kir.entities[entityName]?.key ?? "id";
  }

  tenantField(): string {
    return (this.kir.multitenancy?.strategy === "discriminator" ? this.kir.multitenancy.field : undefined) ?? "tenantId";
  }

  fieldType(entityName: string, field: string): string | undefined {
    return this.kir.entities[entityName]?.fields?.[field]?.type;
  }

  isField(entityName: string, property: string): boolean {
    return Object.hasOwn(this.kir.entities[entityName]?.fields ?? {}, property);
  }

  isTenantProperty(property: string): boolean {
    return property === "tenantId" || property === "tenant_id" || property === this.tenantField();
  }

  isRuntimeProperty(entityName: string, property: string): boolean {
    if (property === this.keyOf(entityName) || property === "id") return true;
    if (this.isTenantProperty(property)) return true;
    if (Object.hasOwn(RUNTIME_KEYS, property)) return true;
    return STORE_OWNED_FIELDS.some((field) => toSnakeCase(field) === toSnakeCase(property));
  }

  /** Checks every property a write names, then separates fields from what the store keeps itself. */
  splitRecord(entityName: string, input: Record<string, unknown>): SplitRecord {
    const fields: Record<string, unknown> = {};
    const runtime: Record<string, unknown> = {};
    for (const [property, value] of Object.entries(input)) {
      if (value === undefined) continue;
      if (this.isRuntimeProperty(entityName, property)) {
        if (this.isTenantProperty(property)) runtime.tenantId = value;
        else if (property === this.keyOf(entityName) || property === "id") runtime.id = value;
        else runtime[RUNTIME_KEYS[property] ?? property] = value;
        continue;
      }
      if (!this.isField(entityName, property)) throw new UnknownFieldError(entityName, property);
      fields[property] = value;
    }
    return { fields, runtime };
  }

  /** The fields the entity declares now. A row may hold more, written under an earlier or a later model. */
  declared(entityName: string): string {
    return JSON.stringify([this.keyOf(entityName), ...Object.keys(this.kir.entities[entityName]?.fields ?? {})]);
  }

  /** The declared fields of a record the store handed out, for a patch to merge into. */
  dataOf(entityName: string, existing: Record<string, unknown>): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    const key = this.keyOf(entityName);
    data[key] = existing[key] ?? existing.id;
    for (const field of Object.keys(this.kir.entities[entityName]?.fields ?? {})) {
      if (field === key) continue;
      if (existing[field] !== undefined) data[field] = existing[field];
    }
    return data;
  }

  decodeRow(entityName: string, row: Record<string, unknown>): Record<string, unknown> {
    const data = JSON.parse(String(row.data ?? "{}")) as Record<string, unknown>;
    return {
      ...this.dataOf(entityName, data),
      [this.keyOf(entityName)]: String(row.id),
      version: Number(row.version ?? 1),
      deleted: Number(row.deleted ?? 0),
      deleted_at: (row.deleted_at as string | null) ?? null,
      created_at: (row.created_at as string | null) ?? null,
      updated_at: (row.updated_at as string | null) ?? null,
      created_by: (row.created_by as string | null) ?? null,
      updated_by: (row.updated_by as string | null) ?? null,
      [this.tenantField()]: (row.tenant_id as string | null) ?? null,
    };
  }

  checkField(entityName: string, property: string): void {
    if (this.isRuntimeProperty(entityName, property)) return;
    if (!this.isField(entityName, property)) throw new UnknownFieldError(entityName, property);
  }

  propertyOf(column: string): string | undefined {
    for (const entity of Object.values(this.kir.entities)) {
      for (const field of Object.keys(entity.fields ?? {})) {
        if (toSnakeCase(field) === column) return field;
      }
    }
    return undefined;
  }
}
