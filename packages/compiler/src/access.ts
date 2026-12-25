/**
 * Who may do what (ADR-0069).
 *
 * A model may say it in fewer words than an engine reads: a role that includes others, the word
 * `everyone`, and `"access": "closed"` for what nobody declares. All three are written out here, so
 * the IR has only lists and maps of roles, and every engine decides as before. So are the conditions
 * of `read`, as a part of the read filter, which a list can apply (ADR-0072).
 */

import { compileExpression, printExpression, type ExprNode } from "@kerangka/k1";
import { holdsAnyRole, lowerReadFilter, ReadFilterLoweringError } from "./read-filter.js";
import type { KIRDocument, RoleDefinition } from "./types.js";

/** The word for any caller, with or without a role. No role can have this name. */
export const EVERYONE = "everyone";

/** What `permissions` of an entity decides. An action and a transition name their `roles` themselves. */
export const PERMISSION_OPERATIONS = ["create", "read", "update", "delete"] as const;

/** What `permissions` of a field decides. A record is deleted as a whole. */
export const FIELD_PERMISSION_OPERATIONS = ["create", "read", "update"] as const;
export type FieldOperation = (typeof FIELD_PERMISSION_OPERATIONS)[number];

/** Whether every answer has the field: a record needs it, and who may read the record may read it. */
export const isAlwaysAnswered = (field: { required?: unknown; permissions?: Record<string, unknown> }): boolean =>
  Boolean(field.required) && field.permissions?.read === undefined;

type Entity = KIRDocument["entities"][string];
/** An action or a transition. Before this pass, `roles` may be the word `everyone`. */
type Operation = { roles?: unknown; everyone?: true };
type Grant = boolean | string;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The names in `roles` of a model, which is a list, or a map from a role to its definition. */
export function roleNames(roles: unknown): string[] {
  if (isRecord(roles)) return Object.keys(roles);
  return Array.isArray(roles) ? roles.filter((role): role is string => typeof role === "string") : [];
}

/** The roles that each role includes itself. A role without any is left out. */
export function roleIncludes(roles: unknown): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [role, definition] of isRecord(roles) ? Object.entries(roles) : []) {
    const included = isRecord(definition) && Array.isArray(definition.includes) ? definition.includes : [];
    if (included.length > 0) found.set(role, included.filter((name): name is string => typeof name === "string"));
  }
  return found;
}

/** The conditions in a map of grants, by role. */
export function conditionsOf(grants: unknown): [role: string, condition: string][] {
  return Object.entries(isRecord(grants) ? grants : {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
}

/** What keeps a list from evaluating a condition on its records, or undefined when it can. */
export function listProblem(condition: string, fields: object = {}): string | undefined {
  try {
    lowerReadFilter(condition, fields);
    return undefined;
  } catch (error) {
    return error instanceof ReadFilterLoweringError ? error.problem : String(error);
  }
}

/**
 * The records that a map of grants lets its roles read, as a predicate, or undefined when a list
 * cannot evaluate each of its conditions.
 *
 * It holds back only whom a condition is about. Who may not read at all is refused by the
 * permission, and an operation such as an update finds its record as it would without the condition.
 */
function readScope(grants: Record<string, unknown>, fields: object): unknown {
  const conditions = conditionsOf(grants);
  if (conditions.some(([, condition]) => listProblem(condition, fields))) return undefined;
  const always = Object.keys(grants).filter((role) => grants[role] === true);
  return [
    "or",
    ["not", holdsAnyRole(conditions.map(([role]) => role))],
    ...(always.length > 0 ? [holdsAnyRole(always)] : []),
    ...conditions.map(([role, condition]) => ["and", holdsAnyRole([role]), lowerReadFilter(condition, fields)]),
  ];
}

/**
 * A condition that does not hold because the actor lacks an attribute and the record lacks a value
 * (ADR-0077). The expression language has a missing value equal another: someone without a team would
 * match every record without one. A comparison under a `!` is left as it is, since it refuses there.
 */
export function withKnownActor(condition: ExprNode, negated = false): ExprNode {
  // A guard may be written as a tree, which is checked later.
  if (!isRecord(condition) || !("$expr" in condition) || !Array.isArray(condition.args)) return condition;
  const { $expr: operator, args } = condition;
  const inner = args.map((argument) => withKnownActor(argument, operator === "!" || operator === "not" ? !negated : negated));
  const same: ExprNode = inner.some((argument, i) => argument !== args[i]) ? { ...condition, args: inner } : condition;
  if (operator !== "==" || negated || args.some((side) => isRecord(side) && "literal" in side)) return same;
  return args
    .filter((side) => isRecord(side) && "$bind" in side && String(side.$bind).startsWith("actor."))
    .reduce<ExprNode>((known, attribute) => ({ $expr: "&&", args: [known, { $expr: "!=", args: [attribute, { literal: null }] }] }), same);
}

/** `withKnownActor` for a condition as text, which stays as written where nothing is added. */
function conditionWithKnownActor(condition: string): string {
  const written = compileExpression(condition);
  const known = withKnownActor(written);
  return known === written ? condition : printExpression(known);
}

/** What an operation is granted to, with each condition as `withKnownActor` has it. */
function grantsToKnown(grants: unknown): unknown {
  const conditions = conditionsOf(grants).map(([role, condition]) => [role, conditionWithKnownActor(condition)]);
  return conditions.length > 0 ? { ...(grants as object), ...Object.fromEntries(conditions) } : grants;
}

/** The read filter that a model wrote: that of the IR, without what `readScope` added. */
export function writtenFilter(entity: { readFilter?: unknown; readConditions?: unknown }): unknown {
  const { readFilter, readConditions } = entity;
  if (readConditions === undefined || !Array.isArray(readFilter)) return readFilter;
  return readFilter[0] === "and" ? readFilter[1] : undefined;
}

/** The first circle of roles that include each other, as `a`, `b`, `a`. */
export function roleCycle(includes: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const done = new Set<string>();
  const visit = (role: string, trail: readonly string[]): string[] | undefined => {
    const start = trail.indexOf(role);
    if (start >= 0) return [...trail.slice(start), role];
    if (done.has(role)) return undefined;
    for (const next of includes.get(role) ?? []) {
      const cycle = visit(next, [...trail, role]);
      if (cycle) return cycle;
    }
    done.add(role);
    return undefined;
  };
  for (const role of includes.keys()) {
    const cycle = visit(role, []);
    if (cycle) return cycle;
  }
  return undefined;
}

/** Writes out who may do what. The roles have to be checked: a circle of them has no end here. */
export class AccessRules {
  private readonly names: string[];
  private readonly includes: Map<string, string[]>;

  constructor(
    private readonly roles: unknown,
    private readonly closed: boolean
  ) {
    this.names = roleNames(roles);
    this.includes = roleIncludes(roles);
  }

  /** What the IR says about access as a whole. */
  header(): Pick<KIRDocument, "roles" | "roleDefinitions" | "access"> {
    return {
      ...(this.roles === undefined ? {} : { roles: this.names }),
      ...(isRecord(this.roles) ? { roleDefinitions: this.roles as Record<string, RoleDefinition> } : {}),
      ...(this.closed ? { access: "closed" as const } : {}),
    };
  }

  /** These roles, and each role that includes one of them. */
  widen(roles: readonly string[]): string[] {
    if (this.includes.size === 0) return [...roles];
    return [...roles, ...this.names.filter((name) => !roles.includes(name) && this.holds(name, roles))];
  }

  /** An entry shows to a role that includes one of its roles. */
  navigation(entries: readonly unknown[]): unknown[] {
    return entries.map((entry) => (isRecord(entry) && Array.isArray(entry.roles) ? { ...entry, roles: this.widen(entry.roles) } : entry));
  }

  private holds(role: string, wanted: readonly string[]): boolean {
    return wanted.includes(role) || (this.includes.get(role) ?? []).some((included) => this.holds(included, wanted));
  }

  entity(entity: Entity): Entity {
    const { permissions: declared = {}, actions, workflow } = entity;
    const { permissions, everyone } = this.permissions(declared);
    // Nobody reaches the record of an embedded entity by itself.
    for (const operation of this.closed && !entity.embedded ? PERMISSION_OPERATIONS : []) {
      // The roles of an action called `create`, `update` or `delete` say who may do that (ADR-0064).
      const answered = Object.hasOwn(declared, operation) || (operation !== "read" && actions?.[operation]?.roles !== undefined);
      if (!answered) permissions[operation] = [];
    }

    const written: Entity = { ...entity, permissions, fields: this.fields(entity.fields) };
    if (Object.keys(permissions).length === 0) delete written.permissions;
    const conditions = conditionsOf(permissions.read);
    const scope = conditions.length > 0 ? readScope(permissions.read as Record<string, unknown>, entity.fields) : undefined;
    if (scope) {
      permissions.read = { ...(permissions.read as object), ...Object.fromEntries(conditions.map(([role]) => [role, true])) };
      written.readFilter = (entity.readFilter === undefined ? scope : ["and", entity.readFilter, scope]) as Entity["readFilter"];
      written.readConditions = Object.fromEntries(conditions);
    }
    // The read filter has the same rule for what is in it.
    for (const [operation, grants] of Object.entries(permissions)) permissions[operation] = grantsToKnown(grants);
    return {
      ...written,
      ...(everyone.length > 0 ? { everyone } : {}),
      ...(workflow ? { workflow: { ...workflow, transitions: this.operations(workflow.transitions) } } : {}),
      ...(actions ? { actions: this.operations(actions, declared) } : {}),
    };
  }

  /** What each operation is granted to, and the operations that are for everyone. */
  private permissions(declared: Record<string, unknown>): { permissions: Record<string, unknown>; everyone: string[] } {
    const permissions: Record<string, unknown> = {};
    const everyone: string[] = [];
    for (const [operation, grant] of Object.entries(declared)) {
      if (grant === EVERYONE) everyone.push(operation);
      else permissions[operation] = Array.isArray(grant) ? this.widen(grant) : isRecord(grant) ? this.grants(grant) : grant;
    }
    return { permissions, everyone };
  }

  /**
   * A field only narrows what its entity grants, so what it says nothing about, or gives to
   * `everyone`, is left to the entity, also in a closed model (ADR-0076).
   */
  private fields(fields: Entity["fields"]): Entity["fields"] {
    return Object.fromEntries(
      Object.entries(fields).map(([name, field]) => {
        if (field.permissions === undefined) return [name, field];
        const { permissions: declared, ...rest } = field;
        const { permissions, everyone } = this.permissions(declared);
        for (const [operation, grants] of Object.entries(permissions)) permissions[operation] = grantsToKnown(grants);
        const restricted = Object.keys(permissions).length > 0;
        return [name, { ...rest, ...(restricted ? { permissions } : {}), ...(everyone.length > 0 ? { everyone } : {}) }];
      })
    );
  }

  /**
   * In a closed model an action called `create`, `update` or `delete` that names no role takes the
   * answer of `permissions`, since it is that operation (ADR-0064). Any other lets nobody run it.
   */
  private operations<T extends Operation>(operations: Record<string, T>, permissions: Record<string, unknown> = {}): Record<string, T> {
    return Object.fromEntries(
      Object.entries(operations).map(([name, operation]) => {
        const { roles: named, ...rest } = operation;
        const unsaid = this.closed ? this.rolesFor(name, permissions) : undefined;
        const roles = Array.isArray(named) ? this.widen(named) : named ?? unsaid;
        if (roles === EVERYONE) return [name, { ...rest, everyone: true } as T];
        return [name, roles === undefined ? operation : { ...operation, roles }];
      })
    );
  }

  /** A condition is about a record, and a list of roles cannot hold it: then nobody, and `verify` says so. */
  private rolesFor(action: string, permissions: Record<string, unknown>): string[] | typeof EVERYONE {
    const grant = action !== "read" && Object.hasOwn(permissions, action) ? permissions[action] : [];
    if (grant === EVERYONE) return EVERYONE;
    if (Array.isArray(grant)) return this.widen(grant);
    const grants = Object.entries(isRecord(grant) ? this.grants(grant) : {});
    return grants.some(([, value]) => typeof value === "string") ? [] : grants.filter(([, value]) => value === true).map(([role]) => role);
  }

  /**
   * A map from a role to its grant, with an entry for each role that includes one of them.
   *
   * `false` denies a role what it includes. Conditions are joined, since one that holds is enough.
   */
  private grants(declared: Record<string, unknown>): Record<string, unknown> {
    const grantOf = (role: string): Grant | undefined => {
      const own = declared[role] as Grant | undefined;
      if (own === false) return false;
      const all = [own, ...(this.includes.get(role) ?? []).map(grantOf)].filter((grant): grant is true | string => Boolean(grant));
      if (all.includes(true)) return true;
      const conditions = [...new Set(all as string[])];
      return conditions.length > 1 ? conditions.map((condition) => `(${condition})`).join(" || ") : conditions[0];
    };
    const roles = [...new Set([...Object.keys(declared), ...this.names])];
    return Object.fromEntries(roles.map((role) => [role, grantOf(role)] as const).filter(([, grant]) => grant !== undefined));
  }
}
