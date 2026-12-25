/**
 * Who may do what, as a table: what each caller is answered for each operation of each entity.
 *
 * Read from the IR the way the engine decides it (`canOperate` for create, read, update and delete,
 * `can` for actions and transitions). Conditions of `permissions` are shown and not evaluated. A
 * guard, a read filter and a tenant narrow an answer further; a note says that they exist.
 */

import { compileExpression } from "@kerangka/k1";
import { PERMISSION_OPERATIONS, writtenFilter } from "./access.js";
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

export type AccessRowKind = "operation" | "action" | "transition";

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
type Operation = { roles?: unknown; everyone?: true; when?: unknown; run?: object; do?: unknown; then?: unknown };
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

/** `create`, `read`, `update` or `delete` of an entity, as `canOperate` and the read filter answer it. */
function operationRule(entity: Entity, operation: string): Rule {
  // An action of this name is the operation (ADR-0064). One called `read` is not.
  const action = operation === "read" ? undefined : (entity.actions?.[operation] as Operation | undefined);
  const permissions = entity.permissions;
  const declared = permissions && Object.hasOwn(permissions, operation) ? permissions[operation] : undefined;
  const conditions: Record<string, string> = operation === "read" ? (entity.readConditions ?? {}) : {};

  const decide = (role: string | null): Decision => {
    if (!holds(action?.roles, role)) return DENIED;
    if (declared === undefined) return ALLOWED;
    if (role === null) return DENIED;
    if (Array.isArray(declared)) return declared.includes(role) ? ALLOWED : DENIED;
    if (!isRecord(declared) || !Object.hasOwn(declared, role)) return DENIED;
    // A condition for `read` that a list can apply is a part of the read filter (ADR-0072).
    const grant = Object.hasOwn(conditions, role) ? conditions[role] : declared[role];
    if (grant === true) return ALLOWED;
    return typeof grant === "string" ? { answer: "conditional", condition: grant } : DENIED;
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

const OWN_WRITES = ["set", "append", "remove", "transition"];

const changesRecord = (statements: unknown): boolean =>
  Array.isArray(statements) &&
  statements.some(
    (statement) =>
      isRecord(statement) &&
      (OWN_WRITES.some((verb) => statement[verb] !== undefined) || changesRecord(statement.then) || changesRecord(statement.else))
  );

/** Whether a run of the action `delete` deletes the record, as `Engine.deletesRecord` says. */
function deletesRecord(entity: Entity, action: Operation): boolean {
  return (
    entity.workflow?.transitions?.delete === undefined &&
    Object.keys(action.run ?? {}).length === 0 &&
    !changesRecord(action.do ?? action.then)
  );
}

function namedRule(entity: Entity, kind: "action" | "transition", name: string): Rule {
  // `can` takes the transition where an action has its name.
  const action = entity.actions?.[name] as Operation | undefined;
  const transition = entity.workflow?.transitions?.[name] as Operation | undefined;
  const decides = (transition ?? action)!;
  const own = kind === "action" ? action! : transition!;
  const notes: AccessNote[] = decides.when === undefined || decides.when === null ? [] : ["guard"];

  // A host asks `permissions.delete` as well before it runs a `delete` that deletes.
  if (kind === "action" && name === "delete" && deletesRecord(entity, own)) {
    return { ...operationRule(entity, "delete"), kind, name, notes };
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

function rulesOf(entity: Entity): Rule[] {
  return [
    ...ACCESS_OPERATIONS.map((operation) => operationRule(entity, operation)),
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
