/**
 * Safe projection helpers for fields that refer to FilesPort objects.
 * File IDs stay server-side in generated UI and canonical FileRef metadata is never copied.
 * License: Apache-2.0
 */

import type { FieldDefinition, KIRDocument } from "../types.js";

export function isFileRefField(field: FieldDefinition | undefined): boolean {
  return field?.type === "file" || (field?.type === "list" && field.element?.type === "file");
}

/** Removes file references recursively before a record is passed into a generic UIDL document. */
export function withoutFileRefValues(
  kir: KIRDocument,
  fields: Record<string, FieldDefinition>,
  record: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(record)) {
    const field = fields[name];
    if (!field || isFileRefField(field)) {
      if (!field) safe[name] = value;
      continue;
    }
    const element = field.type === "list" ? field.element : field;
    const nested = element && fieldsFor(kir, element);
    if (nested && Array.isArray(value)) {
      safe[name] = value.map((item) => isRecord(item) ? withoutFileRefValues(kir, nested, item) : item);
    } else if (nested && isRecord(value)) {
      safe[name] = withoutFileRefValues(kir, nested, value);
    } else {
      safe[name] = value;
    }
  }
  return safe;
}

function fieldsFor(kir: KIRDocument, field: FieldDefinition): Record<string, FieldDefinition> | undefined {
  if (field.type === "file" || field.type === "list") return undefined;
  const target = field.type === "ref" ? field.target : field.type;
  if (!target) return undefined;
  const entity = kir.entities[target];
  if (entity?.embedded) return entity.fields;
  return kir.types?.[target]?.fields;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
