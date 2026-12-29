/**
 * Applies filter, search, sort and page to records a transaction holds in memory, so a read
 * inside a transaction sees the writes that are waiting for its batch.
 * License: Apache-2.0
*/

import type { QueryFilter, QueryOptions, QueryResult } from "@kerangka/ports";
import type { ReadScope, RecordLayout } from "./layout.js";
import { overlayRecords, type TxScope } from "./overlay.js";

function compareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (left === null || left === undefined) return -1;
  if (right === null || right === undefined) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "boolean" || typeof right === "boolean") return Number(left) - Number(right);
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchesFilter(record: Record<string, unknown>, filter: QueryFilter | undefined): boolean {
  for (const [field, value] of Object.entries(filter ?? {})) {
    if (value === null || value === undefined) return false;
    if (record[field] !== value) return false;
  }
  return true;
}

function matchesSearch(record: Record<string, unknown>, text: string, fields: readonly string[]): boolean {
  const needle = text.toLowerCase();
  return fields.some((field) => typeof record[field] === "string" && (record[field] as string).toLowerCase().includes(needle));
}

function sortRecords(records: Record<string, unknown>[], sort: Record<string, "asc" | "desc"> | undefined, key: string): Record<string, unknown>[] {
  const entries = Object.entries(sort ?? {});
  for (const [, dir] of entries) {
    if (String(dir).toLowerCase() !== "asc" && String(dir).toLowerCase() !== "desc") {
      throw new RangeError("A sort direction must be asc or desc.");
    }
  }
  return [...records].sort((a, b) => {
    for (const [field, dir] of entries) {
      const result = compareValues(a[field], b[field]);
      if (result !== 0) return String(dir).toLowerCase() === "desc" ? -result : result;
    }
    return compareValues(a[key] ?? a.id, b[key] ?? b.id);
  });
}

function wholeNumber(value: number, name: string): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number.`);
  return value;
}

export function queryRecords(
  records: Record<string, unknown>[],
  options: { filter?: QueryFilter; query?: QueryOptions; searchFields: string[]; key: string }
): QueryResult {
  let kept = records.filter((record) => matchesFilter(record, options.filter));
  const text = options.query?.search?.trim();
  if (text) kept = kept.filter((record) => matchesSearch(record, text, options.searchFields));
  kept = sortRecords(kept, options.query?.sort, options.key);
  const total = kept.length;
  const limit = options.query?.limit === undefined ? undefined : wholeNumber(options.query.limit, "limit");
  const offset = limit === undefined || options.query?.offset === undefined ? 0 : wholeNumber(options.query.offset, "offset");
  const items = limit === undefined ? kept : kept.slice(offset, offset + limit);
  return { items, total, limit: options.query?.limit, offset: options.query?.offset };
}

/** Lists records inside a transaction from the database plus the writes that wait for its batch. */
export async function findInTransaction<T>(
  layout: RecordLayout,
  scope: TxScope,
  entityName: string,
  filter?: QueryFilter,
  options?: QueryOptions
): Promise<QueryResult<T>> {
  for (const field of Object.keys(filter ?? {})) layout.checkField(entityName, field);
  for (const field of Object.keys(options?.sort ?? {})) layout.checkField(entityName, field);
  const key = layout.keyOf(entityName);
  const scopeRead: ReadScope = { tenantId: options?.tenantId, includeSoftDeleted: options?.includeSoftDeleted };
  const rows = await layout.listRows(entityName, scopeRead);
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) byId.set(String(row[key] ?? row.id), row);
  for (const [id, record] of overlayRecords(scope, entityName)) {
    if (record === null) byId.delete(id);
    else byId.set(id, record);
  }
  const visible = [...byId.values()].filter((record) => layout.visible(record, scopeRead));
  const result = queryRecords(visible, {
    filter,
    query: options,
    searchFields: layout.searchFields(entityName, options?.unsearched),
    key,
  });
  return result as QueryResult<T>;
}
