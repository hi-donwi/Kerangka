/**
 * How the D1 store keeps records: one physical table per entity, or metadata rows with an
 * indexed JSON value. Both keep the same StorePort contract.
 * License: Apache-2.0
 */

import type { QueryFilter, QueryOptions, QueryResult, StorePort } from "@kerangka/ports";
import type { WriteContext, WritePlan } from "./statements.js";

export type LayoutMode = "tables" | "json";

export interface ReadScope {
  tenantId?: string;
  includeSoftDeleted?: boolean;
}

export interface WriteOptions {
  tenantId?: string;
  actor?: { id?: string };
  expectedVersion?: number;
}

export interface DeleteOptions extends WriteOptions {
  soft?: boolean;
}

export interface RecordLayout {
  readonly mode: LayoutMode;
  initSchema(): Promise<void>;
  ensureReady(entityName: string, record?: Record<string, unknown>): Promise<void>;
  keyOf(entityName: string): string;
  read(entityName: string, id: string | number, scope?: ReadScope): Promise<Record<string, unknown> | null>;
  writeCreate(entityName: string, record: Record<string, unknown>, options?: WriteOptions): Promise<WritePlan>;
  writeUpdate(
    entityName: string,
    existing: Record<string, unknown>,
    id: string | number,
    patch: Record<string, unknown>,
    options?: WriteOptions
  ): Promise<WritePlan>;
  writeDelete(
    entityName: string,
    existing: Record<string, unknown>,
    id: string | number,
    options?: DeleteOptions
  ): Promise<WritePlan>;
  find(entityName: string, filter?: QueryFilter, options?: QueryOptions): Promise<QueryResult>;
  listRows(entityName: string, scope?: ReadScope): Promise<Record<string, unknown>[]>;
  checkField(entityName: string, property: string): void;
  visible(record: Record<string, unknown>, scope?: ReadScope): boolean;
  propertyOf(column: string): string | undefined;
  conflictField(context: WriteContext): Promise<string | undefined>;
  tenantField(): string;
  searchFields(entityName: string, unsearched?: readonly string[]): string[];
}

/** The methods a layout shares with the store that fit its own storage. */
export type LayoutStore = StorePort;
