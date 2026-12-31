/**
 * Kerangka JSON Schema field mapper (shared)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Every JSON-shaped projection needs the same type mapping, and three copies of the
 * same switch had already drifted apart: one knew `format: uuid`, another did not;
 * one inlined a list of references, another did not. This is the one mapping, and the
 * projections supply only where their `$ref` pointers point.
 *
 * Facts JSON Schema cannot express — a reference target, uniqueness — are published
 * as `x-kerangka-*` rather than dropped or hidden in prose, so a form generator or a
 * validator can act on them.
 */

import type { FieldOperation } from "../access.js";
import { FieldDefinition, KIRDocument } from "../types.js";
import { fieldAccessSchema } from "./openapi-access.js";

export interface JsonSchemaFieldOptions {
  /** Where a `$ref` points, e.g. `#/components/schemas` or `#/$defs`. */
  refBase: string;
  /**
   * What is stored inline: embedded entities and object types. A field of one of these *is* the
   * document, so it resolves through `$ref`; a reference to anything else is a key, so it is a string.
   */
  embeddedTargets?: ReadonlySet<string>;
  /** What the schema is for, where it is not for all of them: who may do it is a part of the schema. */
  operations?: readonly FieldOperation[];
}

/** The names of the model's embedded entities and object types, from the compiled IR. */
export function embeddedTargetsOf(kir: KIRDocument): Set<string> {
  return new Set([
    ...Object.entries(kir.entities ?? {})
      .filter(([, entity]) => entity?.embedded)
      .map(([name]) => name),
    ...Object.keys(kir.types ?? {}),
  ]);
}

/** One schema for each object type. A server takes no key besides its fields (ADR-0066). */
export function valueTypeSchemas(kir: KIRDocument, options: JsonSchemaFieldOptions): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(kir.types ?? {}).map(([name, type]) => {
      const fields = Object.entries(type.fields);
      // A field with a default may be left out.
      const required = fields.filter(([, field]) => field.required && field.default === undefined).map(([field]) => field);
      const rules = [...(type.rules ?? []), ...(type.invariants ?? [])].map((rule) => rule.message);
      return [
        name,
        {
          type: "object",
          ...(type.description ? { description: type.description } : {}),
          properties: Object.fromEntries(fields.map(([field, definition]) => [field, toJsonSchemaField(definition, options)])),
          ...(required.length > 0 ? { required } : {}),
          additionalProperties: false,
          ...(rules.length > 0 ? { "x-kerangka-rules": rules } : {}),
        },
      ];
    })
  );
}

/** The types whose `min` and `max` bound a length in characters. */
const TEXT_TYPES: ReadonlySet<string> = new Set(["string", "text", "email", "url"]);

export function toJsonSchemaField(
  field: FieldDefinition,
  options: JsonSchemaFieldOptions
): Record<string, unknown> {
  const schema = typeSchema(field, options);
  const restricted = field?.permissions && fieldAccessSchema(field, options.operations);
  if (!restricted) return schema;
  const description = [schema.description, restricted.description].filter(Boolean).join(" ");
  return { ...schema, description, "x-kerangka-access": restricted.access };
}

function typeSchema(field: FieldDefinition, options: JsonSchemaFieldOptions): Record<string, unknown> {
  const schema: Record<string, unknown> = {};
  if (field?.type !== undefined && options.embeddedTargets?.has(field.type)) {
    return { $ref: `${options.refBase}/${field.type}`, ...(field.description ? { description: field.description } : {}) };
  }
  const type = (field?.type ?? "string").toLowerCase();

  switch (type) {
    case "string":
    case "text":
      schema.type = "string";
      break;
    case "uuid":
      schema.type = "string";
      schema.format = "uuid";
      break;
    case "email":
      schema.type = "string";
      schema.format = "email";
      break;
    case "url":
      // The engine accepts an http or https address and nothing else, so a link a form
      // renders can never be `javascript:`. `format: uri` alone would allow every scheme.
      schema.type = "string";
      schema.format = "uri";
      schema.pattern = "^https?://";
      break;
    case "date":
      schema.type = "string";
      schema.format = "date";
      break;
    case "datetime":
    case "timestamp":
      schema.type = "string";
      schema.format = "date-time";
      break;
    case "time":
      schema.type = "string";
      schema.format = "time";
      break;
    case "int":
    case "integer":
      schema.type = "integer";
      break;
    case "float":
      schema.type = "number";
      schema.format = "float";
      break;
    case "decimal":
    case "numeric":
    case "money":
      // A decimal travels as a JSON string so a value never passes through a binary
      // float (spec/semantics/numbers.md §2.1). The pattern is the wire form; precision
      // and scale are published as an annotation JSON Schema cannot otherwise state.
      schema.type = "string";
      schema.pattern = "^-?\\d+(\\.\\d+)?$";
      if (field.precision !== undefined && field.scale !== undefined) {
        schema["x-kerangka-decimal"] = `decimal(${field.precision},${field.scale})`;
      }
      break;
    case "number":
    case "double":
      // A binary float, distinct from the exact `decimal` above.
      schema.type = "number";
      break;
    case "bool":
    case "boolean":
      schema.type = "boolean";
      break;
    case "enum":
      schema.type = "string";
      if (field.values && field.values.length > 0) schema.enum = field.values;
      break;
    case "file":
      schema.type = "string";
      schema["x-kerangka-file-ref"] = true;
      schema.description = "Verified FilesPort object id";
      break;
    case "ref": {
      const target = field.target || "entity";
      if (options.embeddedTargets?.has(target)) {
        return { ...schema, $ref: `${options.refBase}/${target}` };
      }
      schema.type = "string";
      schema["x-kerangka-ref"] = target;
      schema.description = `Reference to ${target}`;
      break;
    }
    case "list":
      schema.type = "array";
      schema.items = field.element
        ? toJsonSchemaField(field.element, options)
        : {};
      break;
    case "json":
      schema.type = "object";
      break;
    default:
      schema.type = "string";
  }

  // `min` and `max` bound what the type measures: a number's value, a text's length in code
  // points (JSON Schema counts characters, so `minLength` agrees with the engine), a list's
  // item count. Anywhere else (a decimal travels as a string, a date as text) a keyword would
  // measure the wrong thing, so the bound is published as an annotation rather than dropped.
  if (schema.type === "number" || schema.type === "integer") {
    if (field.min !== undefined) schema.minimum = field.min;
    if (field.max !== undefined) schema.maximum = field.max;
  } else if (TEXT_TYPES.has(type)) {
    if (field.min !== undefined) schema.minLength = field.min;
    if (field.max !== undefined) schema.maxLength = field.max;
  } else if (schema.type === "array") {
    if (field.min !== undefined) schema.minItems = field.min;
    if (field.max !== undefined) schema.maxItems = field.max;
  } else {
    if (field.min !== undefined) schema["x-kerangka-min"] = field.min;
    if (field.max !== undefined) schema["x-kerangka-max"] = field.max;
  }

  if (field.default !== undefined) {
    // A default may be a call — `= today()` — and a form generator would prefill the
    // literal text "today()". A value the engine computes is an annotation, not a
    // default: the annotation says what the model said, and the schema stays valid.
    if (isJsonValue(field.default)) {
      schema.default = field.default;
    } else {
      schema["x-kerangka-default"] = field.default;
    }
  }
  if (field.unique) schema["x-kerangka-unique"] = true;
  if (field.compute) schema.readOnly = true;
  if (field.description) schema.description = field.description;

  return schema;
}

/**
 * Whether a default is a value JSON can carry. `draft`, `0`, and `true` are; `today()`
 * and an expression AST are not, and quoting makes even a parenthesised string safe.
 */
function isJsonValue(value: unknown): boolean {
  if (typeof value === "number" || typeof value === "boolean" || value === null) return true;
  // A list default such as `[]` is a JSON value. An object is not taken the same way: an
  // expression AST is an object, and the two cannot be told apart from the value alone.
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (text.startsWith('"') || text.startsWith("'")) return true;
  return !text.includes("(");
}
