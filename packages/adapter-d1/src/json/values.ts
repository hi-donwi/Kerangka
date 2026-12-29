/**
 * How a field value is projected for filtering, search and sorting in the JSON layout.
 * License: Apache-2.0
 */

export interface ProjectedValue {
  kind: "num" | "text";
  text: string | null;
  num: number | null;
}

const NUMBER_TYPES = new Set(["int", "integer", "float", "number", "double", "decimal"]);
const BOOLEAN_TYPES = new Set(["bool", "boolean"]);

export function isNumericType(type: string | undefined): boolean {
  return NUMBER_TYPES.has(type ?? "");
}

export function isBooleanType(type: string | undefined): boolean {
  return BOOLEAN_TYPES.has(type ?? "");
}

/** The column of `_d1_fields` a comparison on a field of this type reads. */
export function compareColumn(type: string | undefined): "value_num" | "value_text" {
  return isNumericType(type) || isBooleanType(type) ? "value_num" : "value_text";
}

export function projectValue(type: string | undefined, value: unknown): ProjectedValue {
  if (value === null || value === undefined) return { kind: isNumericType(type) ? "num" : "text", text: null, num: null };
  if (isBooleanType(type) || typeof value === "boolean") {
    const flag = typeof value === "string" ? value === "true" || value === "1" : Boolean(value);
    return { kind: "num", text: String(flag), num: flag ? 1 : 0 };
  }
  if (isNumericType(type) || typeof value === "number") {
    const num = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(num)) return { kind: "num", text: String(value), num };
    return { kind: "num", text: String(value), num: null };
  }
  if (typeof value === "object") {
    return { kind: "text", text: JSON.stringify(value), num: null };
  }
  return { kind: "text", text: String(value), num: null };
}

/** The value bound in a filter comparison on a field of this type. */
export function boundValue(type: string | undefined, value: unknown): string | number | null {
  const projected = projectValue(type, value);
  if (isNumericType(type) || isBooleanType(type)) return projected.num;
  return projected.text;
}

/** The canonical key of a unique value: two values of different types never collide. */
export function uniqueKey(value: unknown): string {
  if (typeof value === "object") return `${typeof value}:${JSON.stringify(value)}`;
  return `${typeof value}:${String(value)}`;
}
