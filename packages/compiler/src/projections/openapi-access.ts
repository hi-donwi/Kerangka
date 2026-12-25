/**
 * Kerangka OpenAPI: who may call an operation
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Read from the IR the way the engine decides it (ADR-0044, ADR-0064, ADR-0068). The document is
 * served to anyone, so it says that a condition, a read filter or a guard exists and never what it
 * tests: their text would tell an anonymous reader how to pass them.
 */

import { FIELD_PERMISSION_OPERATIONS, type FieldOperation } from "../access.js";
import type { FieldDefinition, KIREntityDefinition } from "../types.js";

/** What one declaration asks of a caller: any of the roles. No requirement means it asks nothing. */
export interface RoleRequirement {
  roles: string[];
  /** Roles that hold only when a condition on the record does. */
  conditionalRoles: string[];
}

export interface AccessDescription {
  access: "open" | "roles" | "none";
  roles?: string[];
  conditionalRoles?: string[];
  /** A second declaration restricts the operation too: the caller needs one of these as well. */
  alsoRequiresOneOf?: string[];
  readFilter?: true;
  guard?: true;
}

/** What `permissions` asks for an operation. An operation left out asks nothing. */
export function permissionRequirement(
  entity: Pick<KIREntityDefinition, "permissions" | "readConditions">,
  operation: string
): RoleRequirement | undefined {
  const permissions = entity.permissions;
  if (!permissions || !Object.hasOwn(permissions, operation)) return undefined;
  const declared = permissions[operation];
  if (Array.isArray(declared)) return { roles: declared.map(String), conditionalRoles: [] };
  const grants = Object.entries((declared ?? {}) as Record<string, unknown>);
  // The compiler wrote the conditions of `read` into the read filter (ADR-0072).
  const conditions = (operation === "read" && entity.readConditions) || {};
  const conditional = ([role, grant]: [string, unknown]) => typeof grant === "string" || Object.hasOwn(conditions, role);
  return {
    roles: grants.filter((entry) => entry[1] === true && !conditional(entry)).map(([role]) => role),
    conditionalRoles: grants.filter(conditional).map(([role]) => role),
  };
}

/** What the `roles` of an action or a transition ask. Without the key it is open, and an empty list lets nobody. */
export function rolesRequirement(roles: readonly string[] | undefined): RoleRequirement | undefined {
  return roles ? { roles: [...roles], conditionalRoles: [] } : undefined;
}

export function describeAccess(
  requirements: (RoleRequirement | undefined)[],
  flags: { listing?: boolean; readFilter?: boolean; guard?: boolean } = {}
): AccessDescription {
  // A list has no one record to test a condition against. Those that it can apply are in the filter.
  const asked = requirements
    .filter((requirement): requirement is RoleRequirement => requirement !== undefined)
    .map((requirement) => (flags.listing ? { ...requirement, conditionalRoles: [] } : requirement));
  const extra = {
    ...(flags.readFilter ? { readFilter: true as const } : {}),
    ...(flags.guard ? { guard: true as const } : {}),
  };
  const [first, second] = asked;
  if (!first) return { access: "open", ...extra };
  if (asked.some(({ roles, conditionalRoles }) => roles.length + conditionalRoles.length === 0)) {
    return { access: "none", ...extra };
  }
  // A second list that holds every role of the first adds nothing.
  const firstRoles = [...first.roles, ...first.conditionalRoles];
  const also = second && !firstRoles.every((role) => second.roles.includes(role)) ? second.roles : undefined;
  return {
    access: "roles",
    roles: first.roles,
    ...(first.conditionalRoles.length > 0 ? { conditionalRoles: first.conditionalRoles } : {}),
    ...(also ? { alsoRequiresOneOf: also } : {}),
    ...extra,
  };
}

/** Whether a caller that `change` lets in may be one that `read` refuses the record (ADR-0073). */
export function mayNotRead(change: AccessDescription, read: AccessDescription): boolean {
  if (change.access === "none") return false;
  if (read.readFilter) return true;
  if (read.access === "open") return false;
  const callers = [...(change.roles ?? []), ...(change.conditionalRoles ?? [])];
  return change.access === "open" || !callers.every((role) => read.roles?.includes(role));
}

const names = (roles: readonly string[]): string => roles.map((role) => `\`${role}\``).join(", ");
const theRoles = (roles: readonly string[]): string => `the ${roles.length === 1 ? "role" : "roles"} ${names(roles)}`;

/** The same facts in plain words, for the description of the operation. */
export function accessSentences(access: AccessDescription): string {
  const sentences: string[] = [];
  if (access.access === "open") {
    sentences.push("Who may call it: every caller.");
  } else if (access.access === "none") {
    sentences.push("Who may call it: nobody.");
  } else {
    const { roles = [], conditionalRoles = [] } = access;
    if (roles.length > 0) sentences.push(`Who may call it: a caller with ${roles.length > 1 ? "one of " : ""}${theRoles(roles)}.`);
    if (conditionalRoles.length > 0) {
      sentences.push(
        `${roles.length > 0 ? "Also" : "Who may call it:"} ${theRoles(conditionalRoles)}, ` +
        `${conditionalRoles.length > 1 ? "each " : ""}only for the records that a condition allows.`
      );
    }
    const also = access.alsoRequiresOneOf;
    if (also) sentences.push(`The caller needs ${also.length > 1 ? "one of " : ""}${theRoles(also)} as well.`);
  }
  if (access.readFilter) {
    sentences.push("A read filter applies: a record outside it is not listed, and asking for it is refused.");
  }
  if (access.guard) sentences.push("A guard of the model must also hold.");
  return sentences.join(" ");
}

/** How a sentence about a field starts, what it says where nobody may, and what the others meet. */
const FIELD_SENTENCES: [operation: FieldOperation, start: string, nobody: string, others: string][] = [
  ["read", "Read by", "No caller reads it: every answer leaves it out.", "Other callers get the record without it."],
  ["create", "Set in a create by", "No caller sets it in a create.", ""],
  ["update", "Changed by", "No caller changes it.", ""],
];

/** Who may use a field, for its schema: nothing where its entity decides (ADR-0076). */
export function fieldAccessSchema(
  field: FieldDefinition,
  operations: readonly FieldOperation[] = FIELD_PERMISSION_OPERATIONS
): { description: string; access: Partial<Record<FieldOperation, AccessDescription>> } | undefined {
  const access: Partial<Record<FieldOperation, AccessDescription>> = {};
  const sentences: string[] = [];
  for (const [operation, start, nobody, others] of FIELD_SENTENCES) {
    const requirement = operations.includes(operation) ? permissionRequirement(field, operation) : undefined;
    if (!requirement) continue;
    access[operation] = describeAccess([requirement]);
    const { roles, conditionalRoles } = requirement;
    const who = [
      ...(roles.length > 0 ? [theRoles(roles)] : []),
      ...(conditionalRoles.length > 0 ? [`${theRoles(conditionalRoles)} where a condition on the record allows it`] : []),
    ];
    sentences.push(...(who.length > 0 ? [`${start} ${who.join(", and by ")}.`, others] : [nobody]));
  }
  return sentences.length > 0 ? { description: sentences.filter(Boolean).join(" "), access } : undefined;
}
