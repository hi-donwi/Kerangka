/**
 * How a value of a physical table is stored, read back and named, as the other SQL stores do.
 * License: Apache-2.0
 */

import { columnOf, isDeclaredProperty, tenantColumn, toSnakeCase, type KIRDocument } from "@kerangka/compiler";
import { DecimalPrecisionError, UnknownFieldError } from "@kerangka/ports";

export const OP_COLUMN = "_kerangka_op";
export const REAL_DIGITS = 15;

export interface TableColumn {
  readonly numeric: boolean;
  readonly notNull: boolean;
}

export interface ColumnReading {
  readonly property: string;
  readonly as: "json" | "boolean" | "text" | "float" | "int" | "undeclared";
}

const TEXT_TYPES = new Set(["string", "text", "email", "enum", "ref", "uuid", "date", "datetime", "instant", "time"]);
const NUMBER_TYPES = new Set(["int", "integer", "float", "number", "double", "decimal", "bool", "boolean"]);

export function columnType(value: unknown): string {
  if (typeof value === "number") return Number.isInteger(value) ? "INTEGER" : "REAL";
  return typeof value === "boolean" ? "INTEGER" : "TEXT";
}

/** Maps a column value to what the caller reads, as the other SQL stores do. */
export function readColumnValue(as: ColumnReading["as"], value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (as === "boolean") return typeof value === "string" && Number(value) === 0 ? false : Boolean(value);
  if ((as === "float" || as === "int") && typeof value === "string") {
    if (value.trim() === "") return null;
    return Number.isFinite(Number(value)) ? Number(value) : value;
  }
  if (as === "json" || (as === "undeclared" && typeof value === "string" && /^[[{]/.test(value))) {
    try {
      return JSON.parse(value as string);
    } catch {
      return value;
    }
  }
  return value;
}

export function serializeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

export function serializeField(kir: KIRDocument | undefined, entityName: string, property: string, value: unknown): unknown {
  if (typeof value === "string" && kir?.entities[entityName]?.fields[property]?.type === "decimal") {
    const [, whole = "", fraction = ""] = /^-?(\d+)(?:\.(\d+))?$/.exec(value.trim()) ?? [];
    const digits = `${whole}${fraction}`.replace(/^0+|0+$/g, "");
    if (digits.length > REAL_DIGITS) throw new DecimalPrecisionError(entityName, property, REAL_DIGITS);
  }
  return serializeValue(value);
}

export function readingsFor(
  kir: KIRDocument | undefined,
  entityName: string,
  tenantCol: string,
  tenantField: string
): Map<string, ColumnReading> {
  const known = new Map<string, ColumnReading>();
  for (const [property, field] of Object.entries(kir?.entities[entityName]?.fields ?? {})) {
    const as = field.type === "list" ? "json"
      : field.type === "boolean" || field.type === "bool" ? "boolean"
      : TEXT_TYPES.has(field.type) ? "text"
      : field.type === "float" ? "float"
      : field.type === "int" || field.type === "integer" ? "int"
      : "undeclared";
    const column = toSnakeCase(property);
    if (!known.has(column)) known.set(column, { property, as });
  }
  if (!known.has(tenantCol)) known.set(tenantCol, { property: tenantField, as: "undeclared" });
  return known;
}

export function deserializeRow(
  entityName: string,
  row: Record<string, unknown>,
  readings: ReadonlyMap<string, ColumnReading>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    if (column === OP_COLUMN) continue;
    const { property, as } = readings.get(column) ?? { property: column, as: "undeclared" };
    result[property] = readColumnValue(as, value);
  }
  return result;
}

export function propertyOfColumn(kir: KIRDocument | undefined, column: string): string | undefined {
  for (const [entityName, entity] of Object.entries(kir?.entities ?? {})) {
    if (toSnakeCase(entity.key ?? "id") === column) return entity.key ?? "id";
    for (const field of Object.keys(entity.fields ?? {})) {
      if (toSnakeCase(field) === column) return field;
    }
  }
  return undefined;
}

export function numberInText(kir: KIRDocument | undefined, entityName: string, property: string): boolean {
  const type = kir?.entities[entityName]?.fields[property]?.type ?? "";
  return NUMBER_TYPES.has(type) && Boolean(kir?.entities[entityName]);
}

export function textTypesHas(type: string): boolean {
  return TEXT_TYPES.has(type);
}

export function checkFieldName(kir: KIRDocument | undefined, entityName: string, property: string): void {
  const column = columnOf(kir, entityName, property);
  if (column === undefined) throw new UnknownFieldError(entityName, property);
  const entity = kir?.entities[entityName];
  if (!entity) return;
  if (Object.hasOwn(entity.fields ?? {}, property) || isDeclaredProperty(kir, entityName, property)) return;
  throw new UnknownFieldError(entityName, property);
}

export function tenantFieldOf(kir: KIRDocument | undefined): string {
  return (tenantColumn(kir) ? kir?.multitenancy?.field : undefined) ?? "tenantId";
}
