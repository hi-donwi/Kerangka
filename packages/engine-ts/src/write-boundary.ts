/**
 * Kerangka write boundary: which properties of a record a caller may set
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 *
 * A create or an update carries a JSON object from outside. The engine validated its values and
 * then stored every property it held, so a caller could approve a record by writing its state,
 * move it to another tenant, or sign it as someone else, without a transition, a permission or a
 * guard ever being asked. This decides, property by property, whose it is to set (ADR-0056).
 */

import type { ActorContext, ValidationErrorItem } from "./types.js";

/** A name as a database writes it, under which a store also answers for what it keeps. */
export const snakeCase = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** The properties a store keeps for every record on its own account, whatever the model declares. */
export const STORE_OWNED_PROPERTIES: readonly string[] = [
  "version",
  "deleted",
  "deletedAt",
  "createdAt",
  "updatedAt",
  "createdBy",
  "updatedBy",
];

const STORE_OWNED: ReadonlySet<string> = new Set([...STORE_OWNED_PROPERTIES, ...STORE_OWNED_PROPERTIES.map(snakeCase)]);

export interface WriteContext {
  /** The stored record an update changes. Absent on a create. */
  existing?: Record<string, unknown>;
  /** The tenant the request acts in, which is the tenant of what it writes. */
  tenantId?: string;
  /** Who writes, which `permissions` of a field ask for (ADR-0076). Nobody, where it is not given. */
  actor?: ActorContext;
}

export type WriteDecision =
  | {
      ok: true;
      /** What the caller may set: declared properties, less those that change nothing. */
      values: Record<string, unknown>;
    }
  | {
      ok: false;
      /** `PERMISSION_DENIED` for another tenant or a field that is not the caller's, else `INPUT_INVALID`. */
      code: "PERMISSION_DENIED" | "INPUT_INVALID";
      reason: string;
      errors: ValidationErrorItem[];
    };

/** The part of a compiled entity this decision reads. */
export interface WritableEntity {
  key?: string;
  fields?: Record<string, unknown>;
  workflow?: { field?: string; initial?: string; states?: string[] };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBlank = (value: unknown): boolean => value === undefined || value === null || value === "";

/** Equality of two JSON values, with an absent one equal to null and key order of no account. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === undefined || left === null || right === undefined || right === null) return (left ?? null) === (right ?? null);
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => sameValue(entry, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].every((key) => sameValue(left[key], right[key]));
  }
  return false;
}

/** Whether the std traits, or a model, marked this field as one the server keeps. */
const isSystemField = (def: unknown): boolean => isRecord(def) && def.system === true;

/** Whether an entity's records have this property: declared, the key, the tenant, or kept by the store. */
export function hasProperty(entity: WritableEntity, tenantField: string, name: string): boolean {
  return (
    Object.hasOwn(entity.fields ?? {}, name) ||
    name === (entity.key ?? "id") ||
    name === "id" ||
    isTenantName(tenantField, name) ||
    STORE_OWNED.has(name)
  );
}

function isTenantName(tenantField: string, name: string): boolean {
  return name === tenantField || name === "tenantId" || name === snakeCase(tenantField) || name === "tenant_id";
}

/**
 * Decides what of `input` may be written, before `permissions` of a field are asked.
 *
 * - A property that already has that value changes nothing, so it is dropped whatever it is: a
 *   client may send back the whole record it read. A `hidden` one it did not read, and dropping it
 *   would tell a caller who guesses that the guess is right.
 * - The tenant is the request's. Another one is refused.
 * - The workflow's state starts at its first state and moves by a transition. Any other value is
 *   refused, not ignored: a caller that asked for an approval must not be told it succeeded.
 * - The key of a stored record is fixed.
 * - What the store or a std trait keeps (`version`, `createdBy`, ...) is ignored, since a client
 *   holding a slightly older copy of the record sends it in good faith.
 * - A property the entity does not have is refused, so a misspelt one is not lost in silence.
 */
export function decideWrite(
  entity: WritableEntity,
  tenantField: string,
  input: Record<string, unknown>,
  context: Omit<WriteContext, "actor"> & { hidden?: readonly string[] } = {}
): WriteDecision {
  const fields = entity.fields ?? {};
  const key = entity.key ?? "id";
  const { existing, hidden = [] } = context;
  const values: Record<string, unknown> = {};
  const errors: ValidationErrorItem[] = [];

  const stateField = entity.workflow ? (entity.workflow.field ?? "status") : undefined;

  for (const [name, value] of Object.entries(input)) {
    if (existing && Object.hasOwn(existing, name) && !hidden.includes(name) && sameValue(existing[name], value)) continue;

    if (isTenantName(tenantField, name)) {
      if (isBlank(value) || value === context.tenantId) continue;
      return {
        ok: false,
        code: "PERMISSION_DENIED",
        reason: existing
          ? "A record cannot change its tenant scope."
          : "A record belongs to the tenant of the request that creates it.",
        errors: [],
      };
    }

    if (name === stateField) {
      const starts = startingStates(entity, stateField);
      const current = existing?.[stateField];
      if (isBlank(value) && isBlank(current)) continue;
      if (isBlank(current) && (starts.length === 0 || starts.includes(String(value)))) {
        values[name] = value;
        continue;
      }
      errors.push({
        field: name,
        code: "READ_ONLY_FIELD",
        message: existing
          ? `Field '${name}' is moved by the workflow: run a transition instead of writing it`
          : `Field '${name}' is moved by the workflow: a new record starts at '${starts.join("' or '")}'`,
      });
      continue;
    }

    if (name === key) {
      if (existing) {
        if (isBlank(value) || String(value) === String(existing[key] ?? existing.id)) continue;
        errors.push({ field: name, code: "READ_ONLY_FIELD", message: `Field '${name}' is the key of the record and cannot change` });
        continue;
      }
      values[name] = value;
      continue;
    }

    if (Object.hasOwn(fields, name)) {
      if (!isSystemField(fields[name])) values[name] = value;
      continue;
    }

    // The store answers a record under `id` too, whatever its key is called.
    if (STORE_OWNED.has(name) || name === "id") continue;

    errors.push({ field: name, code: "UNKNOWN_FIELD", message: `Field '${name}' is not a field of this entity` });
  }

  if (errors.length > 0) {
    return { ok: false, code: "INPUT_INVALID", reason: "The record sets fields a caller cannot set", errors };
  }
  return { ok: true, values };
}

/** The states a record may be created in: the workflow's initial state, or the field's own default. */
function startingStates(entity: WritableEntity, stateField: string): string[] {
  const def = entity.fields?.[stateField];
  const declared = isRecord(def) ? def.default : undefined;
  const starts = [entity.workflow?.initial ?? entity.workflow?.states?.[0], declared];
  return [...new Set(starts.filter((state): state is string => typeof state === "string" && state !== ""))];
}
