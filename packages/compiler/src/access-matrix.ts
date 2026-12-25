/**
 * Who may do what, as a table: what each caller is answered for each operation of each entity.
 *
 * Read from the IR the way the engine decides it (`canOperate` for create, read, update and delete,
 * `can` for actions and transitions). Conditions of `permissions` are shown and not evaluated. A
 * guard, a read filter and a tenant narrow an answer further; a note says that they exist.
 */

import { compileExpression } from "@kerangka/k1";
import { FIELD_PERMISSION_OPERATIONS, PERMISSION_OPERATIONS, writtenFilter } from "./access.js";
import type { KIRDocument } from "./types.js";

/** The operations of every entity, in the order of a row. */
export const ACCESS_OPERATIONS: readonly string[] = PERMISSION_OPERATIONS;

export type AccessAnswer = "allowed" | "denied" | "conditional";

export interface AccessCell {
  /** `null` is a caller with no role. */
  role: string | null;
  answer: AccessAnswer;
  /** The condition on the record, where the answer is `conditional`. */
  condition?: string;
}

/**
 * Where the answers of a row come from: the model names roles, names no role (in a closed model also
 * by saying nothing), says `everyone`, or says nothing in an open model.
 */
export type AccessSource = "roles" | "nobody" | "everyone" | "unsaid";

export type AccessNote = "guard" | "read-filter" | "deleted-hidden" | "conditions-cannot-list";

/** The name of a `field` row is that of the field and what is done to it: `salary.read`. */
export type AccessRowKind = "operation" | "field" | "action" | "transition";

export interface AccessRow {
  kind: AccessRowKind;
  name: string;
  source: AccessSource;
  notes: AccessNote[];
  cells: AccessCell[];
}

export interface AccessEntity {
  name: string;
  /** Each request is held to the tenant of its caller. */
  tenantScoped: boolean;
  rows: AccessRow[];
}

export interface AccessMatrix {
  app: string;
  closed: boolean;
  /** No role first, then the roles of the model, then those that it names and does not declare. */
  callers: (string | null)[];
  entities: AccessEntity[];
}

type Entity = KIRDocument["entities"][string];
type Operation = { roles?: unknown; everyone?: true; when?: unknown };
type Decision = Omit<AccessCell, "role">;

/** How one row answers a role. A further kind of row is another function that returns these. */
interface Rule {
  kind: AccessRowKind;
  name: string;
  source: AccessSource;
  notes: AccessNote[];
  decide: (role: string | null) => Decision;
  /** The roles that the declaration names. */
  named: string[];
}

const ALLOWED: Decision = { answer: "allowed" };
const DENIED: Decision = { answer: "denied" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What `roles` of an action or a transition lets in. Without it everyone, and what is no list nobody. */
const holds = (required: unknown, role: string | null): boolean =>
  required === undefined || required === null || (Array.isArray(required) && role !== null && required.includes(role));

const namedBy = (declared: unknown): string[] =>
  Array.isArray(declared) ? declared.map(String) : isRecord(declared) ? Object.keys(declared) : [];

/** Whether a declaration lets no role at all in. */
const shutsOut = (declared: unknown): boolean =>
  Array.isArray(declared)
    ? declared.length === 0
    : !isRecord(declared) || Object.values(declared).every((grant) => grant !== true && typeof grant !== "string");

function source(declared: unknown[], everyone: boolean): AccessSource {
  const said = declared.filter((one) => one !== undefined);
  if (said.length === 0) return everyone ? "everyone" : "unsaid";
  return said.some(shutsOut) ? "nobody" : "roles";
}

/** What a grant of `permissions` answers a role. */
function granted(declared: unknown, role: string | null): Decision {
  if (role === null) return DENIED;
  if (Array.isArray(declared)) return declared.includes(role) ? ALLOWED : DENIED;
  if (!isRecord(declared) || !Object.hasOwn(declared, role)) return DENIED;
  const grant = declared[role];
  if (grant === true) return ALLOWED;
  return typeof grant === "string" ? { answer: "conditional", condition: grant } : DENIED;
}

/** `create`, `read`, `update` or `delete` of an entity, as `canOperate` and the read filter answer it. */
function operationRule(entity: Entity, operation: string): Rule {
  // An action of this name is the operation (ADR-0064). One called `read` is not.
  const action = operation === "read" ? undefined : (entity.actions?.[operation] as Operation | undefined);
  const permissions = entity.permissions;
  const declared = permissions && Object.hasOwn(permissions, operation) ? permissions[operation] : undefined;
  const conditions: Record<string, string> = operation === "read" ? (entity.readConditions ?? {}) : {};

  const decide = (role: string | null): Decision => {
    if (!holds(action?.roles, role)) return DENIED;
    // A condition for `read` that a list can apply is a part of the read filter (ADR-0072).
    if (role !== null && Object.hasOwn(conditions, role)) return { answer: "conditional", condition: conditions[role]! };
    return declared === undefined ? ALLOWED : granted(declared, role);
  };

  const notes: AccessNote[] = [];
  if (action?.when !== undefined) notes.push("guard");
  if (operation === "read") {
    if (writtenFilter(entity) !== undefined) notes.push("read-filter");
    if (entity.fields?.deleted !== undefined || entity.fields?.deletedAt !== undefined) notes.push("deleted-hidden");
    if (isRecord(declared) && Object.values(declared).some((grant) => typeof grant === "string")) {
      notes.push("conditions-cannot-list");
    }
  }

  return {
    kind: "operation",
    name: operation,
    source: source([action?.roles, declared], Boolean(entity.everyone?.includes(operation) || action?.everyone)),
    notes,
    decide,
    named: [...namedBy(action?.roles), ...namedBy(declared)],
  };
}

function namedRule(entity: Entity, kind: "action" | "transition", name: string): Rule {
  // `can` takes the transition where an action has its name.
  const action = entity.actions?.[name] as Operation | undefined;
  const transition = entity.workflow?.transitions?.[name] as Operation | undefined;
  const decides = (transition ?? action)!;
  const notes: AccessNote[] = decides.when === undefined || decides.when === null ? [] : ["guard"];

  // An action with the name of an operation is that operation (ADR-0064). One called `read` is not.
  if (transition === undefined && name !== "read" && ACCESS_OPERATIONS.includes(name)) {
    return { ...operationRule(entity, name), kind, name, notes };
  }
  return {
    kind,
    name,
    source: source([decides.roles], Boolean(decides.everyone)),
    notes,
    decide: (role) => (holds(decides.roles, role) ? ALLOWED : DENIED),
    named: namedBy(decides.roles),
  };
}

/** What a field says about an operation, or nothing where it leaves it to the entity (ADR-0076). */
const fieldGrant = (entity: Entity, field: string, operation: string): unknown => {
  const permissions = entity.fields?.[field]?.permissions;
  return permissions && Object.hasOwn(permissions, operation) ? permissions[operation] : undefined;
};

/** The operations that fields restrict. Who may not do it to the record may not do it to the field. */
function fieldRules(entity: Entity): Rule[] {
  return Object.keys(entity.fields ?? {}).flatMap((field) =>
    FIELD_PERMISSION_OPERATIONS.flatMap((operation): Rule[] => {
      const declared = fieldGrant(entity, field, operation);
      if (declared === undefined) return [];
      const record = operationRule(entity, operation);
      return [
        {
          kind: "field",
          name: `${field}.${operation}`,
          source: source([declared], false),
          notes: [],
          decide: (role) => both(record.decide(role), granted(declared, role)),
          named: namedBy(declared),
        },
      ];
    })
  );
}

function both(one: Decision, other: Decision): Decision {
  if (one.answer === "denied" || other.answer === "denied") return DENIED;
  const conditions = [...new Set([one.condition, other.condition].filter((condition) => condition !== undefined))];
  if (conditions.length === 0) return ALLOWED;
  return { answer: "conditional", condition: conditions.length === 1 ? conditions[0]! : conditions.map((condition) => `(${condition})`).join(" && ") };
}

function rulesOf(entity: Entity): Rule[] {
  return [
    ...ACCESS_OPERATIONS.map((operation) => operationRule(entity, operation)),
    ...fieldRules(entity),
    ...Object.keys(entity.actions ?? {}).map((name) => namedRule(entity, "action", name)),
    ...Object.keys(entity.workflow?.transitions ?? {}).map((name) => namedRule(entity, "transition", name)),
  ];
}

export function accessMatrix(kir: KIRDocument): AccessMatrix {
  // Nobody reaches the record of an embedded entity by itself.
  const entities = Object.entries(kir.entities ?? {})
    .filter(([, entity]) => !entity.embedded)
    .map(([name, entity]) => ({ name, entity, rules: rulesOf(entity) }));
  const named = entities.flatMap(({ rules }) => rules.flatMap((rule) => rule.named));
  const callers = [null, ...new Set([...(kir.roles ?? []), ...named])];

  return {
    app: kir.app,
    closed: kir.access === "closed",
    callers,
    entities: entities.map(({ name, entity, rules }) => ({
      name,
      tenantScoped: Boolean(
        kir.multitenancy !== undefined || entity.fields?.tenantId !== undefined || (entity as { traits?: string[] }).traits?.includes("std:tenantScoped")
      ),
      rows: rules.map(({ kind, name: row, source: from, notes, decide }) => ({
        kind,
        name: row,
        source: from,
        notes,
        cells: callers.map((role) => ({ role, ...decide(role) })),
      })),
    })),
  };
}

/** What `role` is answered for an operation of `entity`, also a role that this model does not know. */
export function operationAccess(entity: Entity, operation: string, role: string | null): Omit<AccessCell, "role"> {
  return operationRule(entity, operation).decide(role);
}

/** What `role` is answered by a field for an operation, of a record for which it may do that. */
export function fieldAccess(entity: Entity, field: string, operation: string, role: string | null): Omit<AccessCell, "role"> {
  const declared = fieldGrant(entity, field, operation);
  return declared === undefined ? ALLOWED : granted(declared, role);
}

/** A condition without what does not change its meaning: spacing, brackets, the order of `&&` and `||`. */
export function conditionMeaning(condition: string): string {
  const ordered = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(ordered);
    if (!isRecord(node)) return node;
    const operator = node.$expr;
    if (operator === "&&" || operator === "||") {
      const flat = (part: unknown): unknown[] =>
        isRecord(part) && part.$expr === operator ? (part.args as unknown[]).flatMap(flat) : [ordered(part)];
      const parts = [...new Set(flat(node).map((part) => JSON.stringify(part)))].sort();
      return parts.length === 1 ? JSON.parse(parts[0]!) : { $expr: operator, args: parts };
    }
    const written = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, ordered(value)]));
    if (operator === "==" || operator === "!=") {
      written.args = (written.args as unknown[]).map((part) => JSON.stringify(part)).sort();
    }
    return written;
  };
  try {
    return JSON.stringify(ordered(compileExpression(condition)));
  } catch {
    return condition;
  }
}
