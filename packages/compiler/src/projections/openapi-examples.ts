/**
 * Kerangka OpenAPI: example values
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * One value for each field, made from its type, its values, its default and its bounds, so that a
 * documented request is one the engine accepts. A rule or a guard of the model is an expression
 * and is not solved here: it may still refuse an example.
 */

import type { FieldDefinition, KIRDocument } from "../types.js";

const clamp = (value: number, field: FieldDefinition): number =>
  Math.min(Math.max(value, field.min ?? value), field.max ?? value);

/** Text of a length within the bounds. */
function text(base: string, field: FieldDefinition): string {
  const padded = base.padEnd(field.min ?? 0, "x");
  return field.max === undefined ? padded : padded.slice(0, field.max);
}

/** A default that is a value as written, and not a call or a reference such as `actor.id`. */
export function literalDefault(field: FieldDefinition): unknown {
  const value = field.default;
  if (typeof value === "number" || typeof value === "boolean") {
    return field.type === "decimal" ? String(value) : value;
  }
  if (typeof value !== "string" || value.includes("(") || value.startsWith("actor.")) return undefined;
  const bare = value.replace(/^(["'])(.*)\1$/, "$2");
  if (field.type === "enum") return field.values?.includes(bare) ? bare : undefined;
  return ["string", "text", "date", "datetime", "decimal"].includes(field.type) ? bare : undefined;
}

/** The value of a key that the caller names itself. */
export function exampleKey(kir: KIRDocument, entityName: string): unknown {
  const entity = kir.entities[entityName]!;
  const field = entity.fields[entity.key]!;
  if (literalDefault(field) === undefined && (field.type === "string" || field.type === "text")) {
    return text(`${entityName.toLowerCase()}-1`, field);
  }
  return exampleValue(kir, entity.key, field);
}

export function exampleValue(kir: KIRDocument, name: string, field: FieldDefinition, depth = 0): unknown {
  const given = literalDefault(field);
  if (given !== undefined) return given;
  // A rule often asks that an end is not before today, so those dates lie well ahead.
  const later = /(due|end|until|expir|deadline)/i.test(name);

  const nested = kir.types?.[field.type] ?? (kir.entities[field.type]?.embedded ? kir.entities[field.type] : undefined);
  const target = field.type === "ref" ? kir.entities[field.target ?? ""] : undefined;
  const inline = nested ?? (target?.embedded ? target : undefined);
  if (inline) {
    if (depth > 3) return {};
    return Object.fromEntries(
      Object.entries(inline.fields)
        .filter(([, child]) => child.required && !child.compute && !(child as { system?: boolean }).system)
        .map(([child, definition]) => [child, exampleValue(kir, child, definition, depth + 1)])
    );
  }

  switch (field.type) {
    case "int":
    case "integer":
    case "float":
    case "number":
    case "double":
      return clamp(1, field);
    case "decimal":
    case "numeric":
    case "money":
      return clamp(1, field).toFixed(field.scale ?? 2);
    case "bool":
    case "boolean":
      return true;
    case "enum":
      return field.values?.[0] ?? "";
    case "uuid":
      return "123e4567-e89b-12d3-a456-426614174000";
    case "email":
      return "user@example.com";
    case "url":
      return "https://example.com/";
    case "date":
      return later ? "2030-01-15" : "2026-01-15";
    case "datetime":
    case "timestamp":
      return later ? "2030-01-15T09:30:00Z" : "2026-01-15T09:30:00Z";
    case "time":
      return "09:30:00";
    case "ref": {
      // The key of a record that has to exist already.
      const key = target?.fields[target.key];
      if (key && target!.key !== "id" && key.type !== "ref") return exampleKey(kir, field.target!);
      return `${(field.target ?? "record").toLowerCase()}-1`;
    }
    case "list": {
      const element = field.element;
      if (!element || depth > 3) return [];
      const count = field.min ?? (field.required ? 1 : 0);
      return Array.from({ length: count }, () => exampleValue(kir, name, element, depth + 1));
    }
    case "json":
      return {};
    default:
      return text(`Example ${name}`, field);
  }
}
