/**
 * Who may do what (ADR-0069).
 *
 * A model may say it in fewer words than an engine reads: a role that includes others, the word
 * `everyone`, and `"access": "closed"` for what nobody declares. All three are written out here, so
 * the IR has only lists and maps of roles, and every engine decides as before.
 */

import type { KIRDocument, RoleDefinition } from "./types.js";

/** The word for any caller, with or without a role. No role can have this name. */
export const EVERYONE = "everyone";

/** What `permissions` of an entity decides. An action and a transition name their `roles` themselves. */
export const PERMISSION_OPERATIONS = ["create", "read", "update", "delete"] as const;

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
    const permissions: Record<string, unknown> = {};
    const everyone: string[] = [];
    for (const [operation, grant] of Object.entries(declared)) {
      if (grant === EVERYONE) everyone.push(operation);
      else permissions[operation] = Array.isArray(grant) ? this.widen(grant) : isRecord(grant) ? this.grants(grant) : grant;
    }
    // Nobody reaches the record of an embedded entity by itself.
    for (const operation of this.closed && !entity.embedded ? PERMISSION_OPERATIONS : []) {
      // The roles of an action called `create`, `update` or `delete` say who may do that (ADR-0064).
      const answered = Object.hasOwn(declared, operation) || (operation !== "read" && actions?.[operation]?.roles !== undefined);
      if (!answered) permissions[operation] = [];
    }

    const written: Entity = { ...entity, permissions };
    if (Object.keys(permissions).length === 0) delete written.permissions;
    return {
      ...written,
      ...(everyone.length > 0 ? { everyone } : {}),
      ...(workflow ? { workflow: { ...workflow, transitions: this.operations(workflow.transitions) } } : {}),
      ...(actions ? { actions: this.operations(actions, declared) } : {}),
    };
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
