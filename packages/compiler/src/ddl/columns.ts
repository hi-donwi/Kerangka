/**
 * Kerangka column names: which column a property is stored in, and how a statement names it
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import type { KIRDocument } from "../types.js";
import { quoteIdentifier, toSnakeCase } from "./generator.js";

/**
 * The properties a store keeps for every record on its own account, beside the ones the model
 * declares. `generateDDL` gives each of them a column.
 */
export const STORE_OWNED_FIELDS: readonly string[] = [
  "version",
  "deleted",
  "deletedAt",
  "createdAt",
  "updatedAt",
  "createdBy",
  "updatedBy",
];

const STORE_OWNED_COLUMNS: ReadonlySet<string> = new Set(STORE_OWNED_FIELDS.map(toSnakeCase));

/** A name that means the same thing quoted and unquoted, in both dialects. */
const PLAIN_COLUMN = /^[a-z_][a-z0-9_]*$/;

/**
 * Words PostgreSQL does not accept as a bare table or column name (its "reserved" and "reserved
 * (can be function or type)" key words). `Order` and `User` are ordinary entity names, so a
 * statement has to quote them, as the generated DDL does.
 */
const RESERVED_WORDS: ReadonlySet<string> = new Set(
  (
    "all analyse analyze and any array as asc asymmetric authorization binary both case cast check " +
    "collate collation column concurrently constraint create cross current_catalog current_date " +
    "current_role current_schema current_time current_timestamp current_user default deferrable desc " +
    "distinct do else end except false fetch for foreign freeze from full grant group having ilike in " +
    "initially inner intersect into is isnull join lateral leading left like limit localtime " +
    "localtimestamp natural not notnull null offset on only or order outer overlaps placing primary " +
    "references returning right select session_user similar some symmetric system_user table tablesample " +
    "then to trailing true union unique user using variadic verbose when where window with"
  ).split(" ")
);

/**
 * A table or column name as a statement writes it: bare when it reads the same either way, quoted
 * when it does not. Whatever `identifier` holds, the result names one thing and ends there.
 */
export function sqlIdentifier(identifier: string): string {
  return PLAIN_COLUMN.test(identifier) && !RESERVED_WORDS.has(identifier) ? identifier : quoteIdentifier(identifier);
}

/** The column that holds a record's tenant, or null when the model declares no tenant column. */
export function tenantColumn(kir: KIRDocument | undefined): string | null {
  return kir?.multitenancy?.strategy === "discriminator" ? toSnakeCase(kir.multitenancy.field ?? "tenantId") : null;
}

/**
 * Whether the model, or the store on its own account, gives an entity's records this property: a
 * declared field, the key, the tenant, or one of `STORE_OWNED_FIELDS`. A property may be written
 * as the model spells it or as its column.
 */
export function isDeclaredProperty(kir: KIRDocument | undefined, entityName: string, property: string): boolean {
  const entity = kir?.entities?.[entityName];
  if (!entity) return false;
  if (Object.hasOwn(entity.fields ?? {}, property)) return true;
  const column = toSnakeCase(property);
  if (!PLAIN_COLUMN.test(column)) return property === (entity.key ?? "id");
  return (
    column === toSnakeCase(entity.key ?? "id") ||
    column === (tenantColumn(kir) ?? "tenant_id") ||
    STORE_OWNED_COLUMNS.has(column) ||
    Object.keys(entity.fields ?? {}).some((field) => toSnakeCase(field) === column)
  );
}

/**
 * The column a property is stored in, or undefined when the name cannot be one.
 *
 * Property names reach a store from requests: a query parameter, a key of a JSON body, a field
 * of a cursor. `toSnakeCase` leaves quotes, comments and semicolons as they are, so a name that is
 * not declared has to be an ordinary identifier before it is allowed near a statement. `tenantId`
 * is the name every caller scopes by, so it finds the tenant column whatever the model calls it.
 */
export function columnOf(kir: KIRDocument | undefined, entityName: string, property: string): string | undefined {
  const fields = kir?.entities?.[entityName]?.fields ?? {};
  if (Object.hasOwn(fields, property)) return toSnakeCase(property);
  if (property === "tenantId") return tenantColumn(kir) ?? "tenant_id";
  const column = toSnakeCase(property);
  return PLAIN_COLUMN.test(column) || property === kir?.entities?.[entityName]?.key ? column : undefined;
}
