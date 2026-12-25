/**
 * Kerangka Model Validator
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Checks a compiled model for names that do not resolve: field types, entity references,
 * fields and inputs used in expressions, function names, workflow states, rule fields,
 * and action targets. Name resolution follows PLAN.md section 5.5.
 */

import { compileExpression, getNextCronRun, isTimezone, K1_FUNCTIONS, K1_OPERATORS, K1_ROW_AGGREGATES, parseDuration } from "@kerangka/k1";
import { pointer, suggestion } from "./diagnostics.js";
import { COMPOSITE_TYPES, PRIMITIVE_TYPES } from "./shorthand.js";
import { CompilerDiagnostic, EntityDefinition, FieldDefinition, KIRDocument, QueryDefinition, ValueTypeDefinition } from "./types.js";

type CompiledEntity = KIRDocument["entities"][string];

/** Where each field, rule, and invariant of an entity was written (traits are inlined). */
export interface EntityOrigins {
  fields: Record<string, string>;
  rules: string[];
  invariants: string[];
  /** By operation. */
  permissions: Record<string, string>;
}

export type Report = (diagnostic: Omit<CompilerDiagnostic, "severity">) => void;

/** Roots that are always available and not checked further (PLAN.md section 5.5). */
const OPEN_ROOTS = new Set(["actor", "uses", "ctx"]);

/** What every table has besides the fields of its entity. */
const AUDIT_FIELDS: readonly string[] = ["createdAt", "updatedAt", "createdBy", "updatedBy"];

interface Scope {
  /** How the scope is named in messages, e.g. "Invoice" or "Line (a row of Invoice.lines)". */
  label: string;
  fields: Record<string, FieldDefinition>;
  /** The enclosing scope, inside a per-row aggregate. */
  outer?: Scope;
  /** Declared action input; undefined where `input` is not checked. */
  input?: { action: string; fields: Record<string, FieldDefinition> };
}

export interface ValidationInput {
  entities: Record<string, CompiledEntity>;
  /** Entities after trait inlining, before compilation: the workflow as written. */
  rawEntities: Record<string, EntityDefinition>;
  origins: Record<string, EntityOrigins>;
  valueTypes: string[];
  /** The object types of the IR, by name. */
  objectTypes: Record<string, ValueTypeDefinition>;
  decisions: Record<string, unknown>;
  policies: Record<string, unknown>;
  /** With `where` and `orderBy` in the form that a store evaluates. */
  queries: Record<string, QueryDefinition>;
  schedules: Record<string, unknown>;
  timezone: string;
  /** Whether the records of every entity belong to a tenant. */
  multitenant: boolean;
  /** The field that holds the tenant, which no entity has to declare. */
  tenantField?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const HIT_POLICIES: readonly string[] = ["first", "unique", "collect"];

const DECISION_KEYS: readonly string[] = [
  "name",
  "description",
  "hitPolicy",
  "inputs",
  "outputs",
  "rows",
  "rules",
  "versions",
  "effectiveDate",
];

/** What a timer can run on any entity, besides the actions and transitions it declares. */
const TIMER_OPERATIONS: readonly string[] = ["delete"];

/** What a store adds to a record besides those. */
const STORED_FIELDS: readonly string[] = ["id", ...AUDIT_FIELDS, "version", "deleted", "deletedAt", "deletedBy"];

const QUERY_KEYS: readonly string[] = ["from", "where", "select", "orderBy", "pageSize", "maxLimit"];

const POLICY_KEYS: readonly string[] = ["on", "when", "run", "target", "with", "input"];

/** What a schedule and a policy can: they have no record of their own, so they can also create one. */
const SCHEDULE_OPERATIONS: readonly string[] = ["create", "delete"];

const SCHEDULE_KEYS: readonly string[] = ["cron", "run", "action", "for", "input"];

/** The statement vocabulary of PLAN.md 5.6: each verb, and the keys that may stand next to it. */
const STATEMENTS = new Map<string, readonly string[]>([
  ["set", []],
  ["append", []],
  ["remove", []],
  ["create", []],
  ["transition", []],
  ["emit", ["data"]],
  ["call", ["with", "input"]],
  ["fail", []],
  ["if", ["then", "else"]],
  ["timer", ["action", "payload"]],
  ["after", ["action", "payload"]],
]);

/** The keys inside a verb that is written as an object with a fixed shape. */
const VERB_KEYS = new Map<string, readonly string[]>([
  ["create", ["entity", "values"]],
  ["emit", ["event"]],
  ["fail", ["code", "message"]],
]);

/** The verbs that an engine only knows with an object. */
const OBJECT_VERBS: readonly string[] = ["set", "append", "remove", "create"];

const TIMER_KEYS: readonly string[] = ["after", "at"];
const ACTION_OF_A_TIMER = 'What a statement runs stands next to its timer: { "timer": { "at": "sendAt" }, "action": "Order.remind" }.';

export class ModelValidator {
  private readonly entityNames: string[];
  private readonly callable: Set<string>;
  private readonly functionNames: string[];
  /** The entity whose statements are being checked, for transition lookup. */
  private currentEntity = "";

  constructor(
    private readonly model: ValidationInput,
    private readonly report: Report
  ) {
    this.entityNames = Object.keys(model.entities);
    this.functionNames = [...K1_FUNCTIONS, ...Object.keys(model.decisions)];
    this.callable = new Set([...this.functionNames, ...K1_OPERATORS]);
  }

  validate(): void {
    for (const [name, entity] of Object.entries(this.model.entities)) {
      this.validateEntity(name, entity);
    }
    for (const [name, type] of Object.entries(this.model.objectTypes)) {
      this.validateType(name, type);
    }
    for (const [name, table] of Object.entries(this.model.decisions)) {
      this.checkDecision(name, table, pointer("decisions", name));
    }
    this.checkQueries(this.model.queries);
    this.checkPolicies(this.model.policies);
    if (!isTimezone(this.model.timezone)) {
      this.report({
        code: "TIMEZONE_INVALID",
        message: `${JSON.stringify(this.model.timezone)} is no time zone.`,
        path: pointer("meta", "timezone"),
        hint: 'Write a name of the IANA database, such as "Asia/Jakarta".',
      });
      return;
    }
    this.checkSchedules(this.model.schedules);
  }

  private validateType(name: string, type: ValueTypeDefinition): void {
    const at = (...rest: (string | number)[]) => pointer("types", name, ...rest);
    const scope: Scope = { label: name, fields: type.fields };
    for (const [fieldName, field] of Object.entries(type.fields)) {
      this.checkFieldType(field, at("fields", fieldName));
    }
    (type.rules ?? []).forEach((rule, i) => {
      if (rule.field !== undefined && !(rule.field in type.fields)) this.unknownField(rule.field, scope, at("rules", i, "field"));
      this.checkExpression(rule.check, scope, at("rules", i));
    });
    (type.invariants ?? []).forEach((inv, i) => this.checkExpression(inv.assert, scope, at("invariants", i)));
  }

  private validateEntity(name: string, entity: CompiledEntity): void {
    this.currentEntity = name;
    const origins = this.model.origins[name]!;
    const at = (...rest: (string | number)[]) => pointer("entities", name, ...rest);
    const scope: Scope = { label: name, fields: entity.fields };

    for (const [fieldName, field] of Object.entries(entity.fields)) {
      const fieldPath = origins.fields[fieldName] ?? at("fields", fieldName);
      this.checkFieldType(field, fieldPath);
      this.checkExpression(field.compute, scope, `${fieldPath}/compute`);
      this.checkFieldPermissions(name, entity, fieldName, `${fieldPath}/permissions`);
    }

    (entity.rules ?? []).forEach((rule, i) => {
      const rulePath = origins.rules[i] ?? at("rules", i);
      if (rule.field !== undefined && !(rule.field in entity.fields)) {
        this.unknownField(rule.field, scope, `${rulePath}/field`);
      }
      this.checkExpression(rule.check, scope, `${rulePath}/check`);
    });

    (entity.invariants ?? []).forEach((inv, i) => {
      this.checkExpression(inv.assert, scope, `${origins.invariants[i] ?? at("invariants", i)}/assert`);
    });

    this.checkCondition(entity.readFilter, name, entity, at("readFilter"));
    for (const [operation, grant] of Object.entries(entity.permissions ?? {})) {
      if (isObject(grant)) this.checkGrants(grant, name, entity, origins.permissions[operation] ?? at("permissions", operation));
    }
    this.checkIndexes(name, entity);
    this.checkTasks(name, entity);

    for (const [actionName, action] of Object.entries(entity.actions ?? {})) {
      const inputFields = action.input ?? {};
      for (const [paramName, param] of Object.entries(inputFields)) {
        this.checkFieldType(param, at("actions", actionName, "input", paramName));
      }
      const actionScope: Scope = { ...scope, input: { action: actionName, fields: inputFields } };
      this.checkExpression(action.when, actionScope, at("actions", actionName, "when"));
      for (const [target, value] of Object.entries(action.run ?? {})) {
        const targetPath = at("actions", actionName, "run", target);
        if (!(target in entity.fields)) {
          this.unknownField(target, scope, targetPath);
        }
        this.checkExpression(value, actionScope, targetPath);
      }
      this.checkStatements(
        (action as { do?: unknown[] }).do ?? action.then,
        `${at("actions", actionName, "do")}`,
      );
    }

    if (entity.workflow) {
      for (const [transName, trans] of Object.entries(entity.workflow.transitions)) {
        this.checkExpression(trans.when, scope, at("workflow", "transitions", transName, "when"));
        this.checkStatements(trans.then, `${at("workflow", "transitions", transName, "then")}`);
        if (trans.after !== undefined) this.checkTimer(trans.after, at("workflow", "transitions", transName, "after"));
        if (trans.timer !== undefined) this.checkTimer(trans.timer, at("workflow", "transitions", transName, "timer"));
      }
      this.checkStates(name, entity);
    }
  }

  /**
   * PLAN.md 5.6: the statement vocabulary is fixed, so a typo is a compile error rather
   * than a statement the engine silently ignores. Cell values are resolved at run time by
   * the cell rule (spec/semantics/cells.md) and are not checked here.
   */
  private checkStatements(statements: unknown, path: string, depth = 0): void {
    if (statements === undefined) return;
    if (!Array.isArray(statements)) {
      this.report({
        code: "SCHEMA_INVALID",
        message: "A statement list must be an array.",
        path,
      });
      return;
    }
    if (depth > 8) {
      this.report({
        code: "SCHEMA_INVALID",
        message: "Statement lists are nested too deeply.",
        path,
        hint: "Reduce the nesting of `if` and `then` statements.",
      });
      return;
    }

    const raw = this.model.rawEntities[this.currentEntity] as
      | { workflow?: { transitions?: Record<string, { then?: unknown[] }> } }
      | undefined;
    const declaredTransitions = Object.keys(raw?.workflow?.transitions ?? {});

    statements.forEach((entry, index) => {
      const atPath = `${path}/${index}`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        this.report({
          code: "SCHEMA_INVALID",
          message: "A statement must be an object.",
          path: atPath,
        });
        return;
      }

      const statement = entry as Record<string, unknown>;
      const written = Object.keys(statement);
      // A statement is identified by its verb, not by the order the JSON happens to
      // list it in: `{"with": {}, "call": "x"}` is the same statement as the reverse.
      const verbs = written.filter((k) => STATEMENTS.has(k));
      if (verbs.length === 0) {
        this.report({
          code: "STATEMENT_UNKNOWN",
          message: `Unknown statement \`${written[0] ?? "(empty)"}\`.`,
          path: atPath,
          hint: `Use one of: ${[...STATEMENTS.keys()].join(", ")}.`,
        });
        return;
      }
      if (verbs.length > 1) {
        this.report({
          code: "SCHEMA_INVALID",
          message: `A statement has one verb, but '${verbs.join("', '")}' were written.`,
          path: atPath,
          hint: "Split them into two statements, one verb each.",
        });
        return;
      }
      const key = verbs[0]!;
      this.checkStatementKeys(key, statement, atPath);

      if (key === "create" && statement.create && typeof statement.create === "object") {
        const target = (statement.create as { entity?: string }).entity;
        if (target && !this.entityNames.includes(target)) {
          this.report({
            code: "UNKNOWN_ENTITY",
            message: `\`create\` refers to unknown entity '${target}'.`,
            path: `${atPath}/create/entity`,
            hint: suggestion(target, this.entityNames, "Did you mean"),
          });
        }
      }

      if (key === "transition" && typeof statement.transition === "string") {
        if (!declaredTransitions.includes(statement.transition)) {
          this.report({
            code: "UNKNOWN_TRANSITION",
            message: `\`transition\` refers to undeclared transition '${statement.transition}'.`,
            path: `${atPath}/transition`,
            hint: declaredTransitions.length
              ? `Declared transitions: ${declaredTransitions.join(", ")}.`
              : "This entity declares no transitions.",
          });
        }
      }

      if (key === "timer" || key === "after") {
        this.checkTimer(statement[key], `${atPath}/${key}`);
        if (typeof statement.action === "string") this.checkOperation(statement.action, `${atPath}/action`, TIMER_OPERATIONS);
      }

      const nested = statement.then as unknown[] | undefined;
      if (nested !== undefined) {
        this.checkStatements(nested, `${atPath}/then`, depth + 1);
      }
      const other = statement.else as unknown[] | undefined;
      if (other !== undefined) {
        this.checkStatements(other, `${atPath}/else`, depth + 1);
      }
    });
  }

  /** A key that no engine reads: a misspelled `action`, or a `when` that would not be a condition. */
  private checkStatementKeys(verb: string, statement: Record<string, unknown>, path: string): void {
    const companions = STATEMENTS.get(verb)!;
    for (const key of Object.keys(statement)) {
      if (key === verb || companions.includes(key)) continue;
      this.report({
        code: "UNKNOWN_KEY",
        message: `\`${verb}\` takes no '${key}'.`,
        path: `${path}/${key}`,
        hint: key === "when"
          ? 'Put the statement in a branch: { "if": "<condition>", "then": [...] }.'
          : companions.length > 0 ? suggestion(key, companions, "keys") : `\`${verb}\` has no other keys.`,
      });
    }
    const value = statement[verb];
    if (isObject(value)) {
      const known = VERB_KEYS.get(verb);
      if (known) this.checkKeys(value, known, `\`${verb}\``, `${path}/${verb}`);
    } else if (OBJECT_VERBS.includes(verb)) {
      this.report({
        code: "SCHEMA_INVALID",
        message: `\`${verb}\` must be an object, not ${JSON.stringify(value)}.`,
        path: `${path}/${verb}`,
        hint: verb === "create" ? 'Write { "create": { "entity": "Name", "values": { ... } } }.' : `Write { "${verb}": { "field": "expression" } }.`,
      });
    }
  }

  /** Reports the keys of an object that nothing reads. Returns whether there are none. */
  private checkKeys(value: Record<string, unknown>, known: readonly string[], owner: string, path: string, hints: Record<string, string> = {}): boolean {
    const unknown = Object.keys(value).filter((key) => !known.includes(key));
    for (const key of unknown) {
      this.report({ code: "UNKNOWN_KEY", message: `${owner} takes no '${key}'.`, path: `${path}/${key}`, hint: hints[key] ?? suggestion(key, known, "keys") });
    }
    return unknown.length === 0;
  }

  /** A timer is a duration, or `{ "after": <duration> }`, or `{ "at": <a field that holds the moment> }`. */
  private checkTimer(timer: unknown, path: string): void {
    if (isObject(timer) && !this.checkKeys(timer, TIMER_KEYS, "A timer", path, { action: ACTION_OF_A_TIMER, run: ACTION_OF_A_TIMER })) return;
    const { after, at } = isObject(timer) ? timer : { after: timer, at: undefined };
    if (after === undefined && typeof at === "string") {
      const fields = this.model.entities[this.currentEntity]!.fields;
      if (!(at in fields)) this.unknownField(at, { label: this.currentEntity, fields }, `${path}/at`);
      return;
    }
    if (after === undefined) {
      this.report({
        code: "TIMER_INVALID",
        message: "A timer needs `after` or `at`.",
        path,
        hint: 'Write "P3D", { "after": "P3D" }, or { "at": "sendAt" }.',
      });
      return;
    }
    this.checkDuration(after, isObject(timer) ? `${path}/after` : path);
  }

  private checkDuration(duration: unknown, path: string): void {
    try {
      parseDuration(duration as string);
    } catch {
      this.report({
        code: "TIMER_INVALID",
        message: `${JSON.stringify(duration)} is not a duration.`,
        path,
        hint: 'Write an ISO 8601 duration such as "P3D" or "PT4H", or a short one such as "3d" or "4h".',
      });
    }
  }

  /** `Entity.operation`, as a timer or a schedule names what it runs. Returns whether there is one. */
  private checkOperation(target: string, path: string, others: readonly string[]): boolean {
    const [entityName = "", operation = ""] = target.split(".");
    const entity = this.model.entities[entityName];
    if (!entity) {
      this.report({
        code: "UNKNOWN_ENTITY",
        message: `'${target}' names no entity of the model.`,
        path,
        hint: suggestion(entityName, this.entityNames, "Write it as Entity.operation. Entities"),
      });
      return false;
    }
    const known = [...this.operationsOf(entity), ...others];
    if (known.includes(operation)) return true;
    this.report({
      code: "UNKNOWN_OPERATION",
      message: `'${operation}' is no action or transition of ${entityName}.`,
      path,
      hint: suggestion(operation, known, "operations"),
    });
    return false;
  }

  private operationsOf(entity: CompiledEntity): string[] {
    return [...Object.keys(entity.workflow?.transitions ?? {}), ...Object.keys(entity.actions ?? {})];
  }

  /** A task that is overdue runs a transition. One that names none, or no time, would never run it. */
  private checkTasks(entityName: string, entity: CompiledEntity): void {
    const at = (...rest: string[]) => pointer("entities", entityName, "workflow", "tasks", ...rest);
    for (const [taskName, task] of Object.entries(entity.workflow?.tasks ?? {})) {
      if (!isObject(task)) continue;
      if (task.due !== undefined) this.checkDuration(task.due, at(taskName, "due"));
      if (task.onOverdue === undefined) continue;
      if (task.due === undefined) {
        this.report({
          code: "TIMER_INVALID",
          message: `The task '${taskName}' has \`onOverdue\` but no \`due\`, so it is never overdue.`,
          path: at(taskName),
          hint: 'Write "due": "P3D".',
        });
      }
      const operations = this.operationsOf(entity);
      if (!operations.includes(task.onOverdue as string)) {
        this.report({
          code: "UNKNOWN_TRANSITION",
          message: `'${String(task.onOverdue)}' is no transition of ${entityName}.`,
          path: at(taskName, "onOverdue"),
          hint: suggestion(String(task.onOverdue), operations, "transitions"),
        });
      }
    }
  }

  /**
   * What `permissions` of a field say, which has to be something that a caller could do with the
   * field: a grant that decides nothing would read as a protection (ADR-0076).
   */
  private checkFieldPermissions(entityName: string, entity: CompiledEntity, fieldName: string, path: string): void {
    const field = entity.fields[fieldName]!;
    if (field.permissions === undefined) return;
    const refuse = (message: string, at: string, hint: string) =>
      this.report({ code: "PERMISSION_FIELD_INVALID", message: `'${entityName}.${fieldName}' ${message}`, path: at, hint });

    if (entity.embedded) {
      return refuse(
        "is a field of an embedded entity, which nobody reads or changes by itself.",
        path,
        "Give the permissions to the field that holds the record."
      );
    }
    if ([entity.key, "id", "version", this.model.tenantField].includes(fieldName)) {
      return refuse("identifies the record, so whoever may read the record reads it.", path, "Leave the permissions of this field out.");
    }
    const state = entity.workflow && (entity.workflow.field ?? "status");
    const setBy =
      fieldName === state ? "a transition" : field.compute !== undefined ? "its expression" : field.system ? "the server" : undefined;
    for (const [operation, grant] of Object.entries(field.permissions)) {
      if (setBy && operation !== "read") {
        const hint = fieldName === state ? "Name the roles of each transition." : "Only `read` is a question for this field.";
        refuse(`is set by ${setBy}, so there is nothing to grant for '${operation}'.`, `${path}/${operation}`, hint);
      } else if (isObject(grant)) {
        this.checkGrants(grant, entityName, entity, `${path}/${operation}`);
      }
    }
  }

  /**
   * The conditions of a permission. An engine evaluates them on the stored record, where a field
   * that nobody declares is null, and `ownr != actor.id` would then hold for everyone.
   */
  private checkGrants(grants: Record<string, unknown>, entityName: string, entity: CompiledEntity, path: string): void {
    const stored = [entity.key, this.model.tenantField, ...STORED_FIELDS].filter((name) => name !== undefined);
    const fields = { ...Object.fromEntries(stored.map((name) => [name, { type: "string", required: false }])), ...entity.fields };
    for (const [role, condition] of Object.entries(grants)) {
      if (typeof condition !== "string") continue;
      const at = `${path}${pointer(role)}`;
      try {
        this.checkExpression(compileExpression(condition), { label: entityName, fields }, at);
      } catch (error) {
        this.report({
          code: "EXPRESSION_ERROR",
          message: `The condition of '${role}' cannot be read: ${(error as Error).message}`,
          path: at,
          hint: "Expression syntax is in spec/k1.ebnf; string literals use single quotes.",
        });
      }
    }
  }

  /**
   * The fields that a list is filtered by. One that is not there has no value in any record, so
   * `!archivd` lets every record through.
   */
  private checkCondition(condition: unknown, entityName: string, entity: CompiledEntity, path: string): void {
    if (!Array.isArray(condition)) return;
    const [tag, ...operands] = condition as unknown[];
    if (tag === "literal" || tag === "actor") return;
    if (tag === "get") this.checkStoredField(operands[0] as string, entityName, entity, path);
    else for (const operand of operands) this.checkCondition(operand, entityName, entity, path);
  }

  private checkStoredField(name: string, entityName: string, entity: CompiledEntity, path: string): void {
    const [root = ""] = String(name).split(".");
    if (root in entity.fields || root === entity.key || root === this.model.tenantField || STORED_FIELDS.includes(root)) return;
    this.unknownField(root, { label: entityName, fields: entity.fields }, path);
  }

  private checkQueries(queries: Record<string, QueryDefinition>): void {
    for (const [name, query] of Object.entries(queries)) {
      const path = (...rest: string[]) => pointer("queries", name, ...rest);
      const invalid = (message: string, at: string, hint: string) => this.report({ code: "QUERY_INVALID", message, path: at, hint });
      for (const key of Object.keys(query)) {
        if (!QUERY_KEYS.includes(key)) invalid(`'${key}' is no part of a query.`, path(key), suggestion(key, QUERY_KEYS, "keys"));
      }
      if (typeof query.from !== "string") {
        invalid(`The query '${name}' reads from no entity.`, path(), 'Write "from": "Invoice".');
        continue;
      }
      const entity = this.model.entities[query.from];
      if (!entity) {
        this.report({
          code: "UNKNOWN_ENTITY",
          message: `'${query.from}' is no entity of the model.`,
          path: path("from"),
          hint: suggestion(query.from, this.entityNames, "entities"),
        });
        continue;
      }
      for (const key of ["select", "orderBy"] as const) {
        if (query[key] !== undefined && !Array.isArray(query[key])) invalid(`'${key}' is a list of fields.`, path(key), `Write "${key}": ["name"].`);
      }
      this.checkCondition(query.where, query.from, entity, path("where"));
      for (const field of [query.select ?? []].flat()) this.checkStoredField(field, query.from, entity, path("select"));
      if (!Array.isArray(query.orderBy)) continue;
      for (const order of query.orderBy) this.checkStoredField((order as { field: string }).field, query.from, entity, path("orderBy"));
    }
  }

  /**
   * A policy that hears of nothing, runs nothing or decides by a name that is not there would pass without a
   * word. Whether the operation it runs is in the model is for `kerangka verify` to say.
   */
  private checkPolicies(policies: Record<string, unknown>): void {
    const scope: Scope = {
      label: "a policy, which reads `event`",
      fields: { event: { type: "json", required: true }, eventMetadata: { type: "json", required: true } },
    };
    for (const [name, policy] of Object.entries(policies)) {
      if (!isObject(policy)) continue;
      const path = (...rest: string[]) => pointer("policies", name, ...rest);
      const invalid = (message: string, at: string, hint: string) => this.report({ code: "POLICY_INVALID", message, path: at, hint });
      for (const key of Object.keys(policy)) {
        if (!POLICY_KEYS.includes(key)) invalid(`'${key}' is no part of a policy.`, path(key), suggestion(key, POLICY_KEYS, "keys"));
      }
      if (typeof policy.on !== "string") invalid(`The policy '${name}' names no event.`, path(), 'Write "on": "InvoicePaid".');
      if (typeof policy.run !== "string") invalid(`The policy '${name}' runs nothing.`, path(), 'Write "run": "Order.markPaid".');
      if (policy.when === undefined) continue;
      if (isObject(policy.when)) this.checkExpression(policy.when, scope, path("when"));
      else invalid("`when` must be a condition.", path("when"), 'Write "when": "event.amount > 100".');
    }
  }

  private checkSchedules(schedules: Record<string, unknown>): void {
    for (const [name, schedule] of Object.entries(schedules)) {
      if (!isObject(schedule)) continue;
      const path = (...rest: string[]) => pointer("schedules", name, ...rest);
      try {
        getNextCronRun(schedule.cron as string, undefined, this.model.timezone);
      } catch {
        this.report({
          code: "SCHEDULE_INVALID",
          message: `The schedule '${name}' has no time to run at: ${JSON.stringify(schedule.cron) ?? "no `cron`"}.`,
          path: path("cron"),
          hint: 'Write five cron fields: "0 1 * * *" is every day at 01:00.',
        });
      }
      const invalid = (message: string, at: string, hint: string) => this.report({ code: "SCHEDULE_INVALID", message, path: at, hint });
      for (const key of Object.keys(schedule)) {
        if (!SCHEDULE_KEYS.includes(key)) {
          invalid(`'${key}' is no part of a schedule.`, path(key), suggestion(key, SCHEDULE_KEYS, "keys"));
        }
      }
      const key = schedule.run === undefined ? "action" : "run";
      const target = schedule[key];
      if (typeof target !== "string") invalid(`The schedule '${name}' runs nothing.`, path(), 'Write "run": "Invoice.markOverdue".');
      else if (this.checkOperation(target, path(key), SCHEDULE_OPERATIONS)) this.checkScheduledRun(schedule, target, path, invalid);
    }
  }

  /** Which records a schedule runs on, and with what input. */
  private checkScheduledRun(
    schedule: Record<string, unknown>,
    target: string,
    path: (...rest: string[]) => string,
    invalid: (message: string, at: string, hint: string) => void
  ): void {
    const [entityName = "", operation = ""] = target.split(".");
    const entity = this.model.entities[entityName]!;
    const scope: Scope = { label: entityName, fields: entity.fields };

    if (operation === "create") {
      if (schedule.for !== undefined) invalid(`'${target}' makes a record, so there are none to pick.`, path("for"), "Leave `for` out.");
      if (this.model.multitenant || "tenantId" in entity.fields) {
        invalid(`A ${entityName} belongs to a tenant, and a schedule has none.`, path(), `Run an operation "for" the records of an entity instead, which has the tenant of each.`);
      }
    } else if (typeof schedule.for !== "string") {
      invalid(`No records are picked for '${target}'.`, path(), `Write "for": a condition on ${entityName}, or "true" for every record.`);
    } else {
      try {
        this.checkExpression(compileExpression(schedule.for), scope, path("for"));
      } catch (error) {
        invalid(`\`for\` cannot be read: ${(error as Error).message}`, path("for"), `Write a condition on ${entityName}, such as "status == 'sent'".`);
      }
    }

    if (schedule.input === undefined) return;
    const takes = operation === "create" ? entity.fields : (entity.actions?.[operation]?.input ?? {});
    if (!isObject(schedule.input)) {
      invalid("`input` must be an object.", path("input"), 'Write "input": { "reason": "nightly" }.');
      return;
    }
    for (const given of Object.keys(schedule.input)) {
      if (!(given in takes)) invalid(`'${target}' takes no input '${given}'.`, path("input", given), suggestion(given, Object.keys(takes), "inputs"));
    }
  }

  /** The parts of a decision table that an engine would otherwise pass over without a word. */
  private checkDecision(name: string, table: unknown, path: string): void {
    const invalid = (message: string, at: string, hint: string) => this.report({ code: "DECISION_INVALID", message, path: at, hint });
    if (!isObject(table)) return;
    for (const key of Object.keys(table)) {
      if (DECISION_KEYS.includes(key)) continue;
      invalid(`'${key}' is no part of a decision table.`, `${path}/${key}`, suggestion(key, DECISION_KEYS, "keys"));
    }
    if (table.hitPolicy !== undefined && !HIT_POLICIES.includes(table.hitPolicy as string)) {
      invalid(`${JSON.stringify(table.hitPolicy)} is not a hit policy.`, `${path}/hitPolicy`, `Use one of: ${HIT_POLICIES.join(", ")}.`);
    }

    const columns: string[] = [];
    for (const key of ["inputs", "outputs"] as const) {
      const declared = table[key];
      if (!Array.isArray(declared) || !declared.every((column) => isObject(column) && typeof column.name === "string")) {
        invalid(`'${key}' of the table '${name}' must be a list of columns.`, `${path}/${key}`, `Write "${key}": [{ "name": "total", "type": "decimal" }].`);
        return;
      }
      columns.push(...declared.map((column) => column.name as string));
    }

    const checkRows = (rows: unknown, at: string) => {
      if (rows === undefined) return;
      if (!Array.isArray(rows)) {
        invalid(`The rows of the table '${name}' must be a list.`, at, 'Write "rows": [{ "total": "> 100", "rate": 5 }].');
        return;
      }
      rows.forEach((row: unknown, index) => {
        if (!isObject(row)) {
          invalid(`Row ${index} of the table '${name}' is no object.`, `${at}/${index}`, "Write a cell for each column, by its name.");
          return;
        }
        for (const cell of Object.keys(row)) {
          if (columns.includes(cell)) continue;
          invalid(`'${cell}' is not a column of the table '${name}'.`, `${at}/${index}/${cell}`, suggestion(cell, columns, "columns"));
        }
      });
    };
    checkRows(table.rows, `${path}/rows`);
    if (Array.isArray(table.versions)) {
      table.versions.forEach((version: unknown, index) => {
        if (isObject(version)) checkRows(version.rows, `${path}/versions/${index}/rows`);
      });
    }
  }

  private checkFieldType(field: FieldDefinition, path: string): void {
    const type = field.type;
    if (
      PRIMITIVE_TYPES.includes(type) ||
      type === "enum" ||
      this.model.valueTypes.includes(type) ||
      this.entityNames.includes(type)
    ) {
      return;
    }
    if (type === "ref") {
      this.checkEntityTarget(field.target, path, "references");
      return;
    }
    if (type === "list") {
      if (field.element?.type === "ref") {
        this.checkEntityTarget(field.element.target, path, "lists");
      } else if (field.element) {
        this.checkFieldType(field.element, path);
      }
      return;
    }
    // A bound the shorthand could not read stays in the type, and "Unknown type 'float > 0'"
    // would send the author to the wrong place. When the word before the bound is no type
    // either, that is the first thing to fix.
    const known = [...PRIMITIVE_TYPES, ...COMPOSITE_TYPES, ...this.model.valueTypes];
    const boundAt = type.search(/(?:^|\s)(?:>=?|<=?)\s*\S/);
    let unknown = type;
    if (boundAt >= 0) {
      const base = type.slice(0, boundAt).trim();
      if (/^[A-Za-z_][\w:@/-]*$/.test(base) && !known.includes(base) && !this.entityNames.includes(base)) {
        unknown = base;
      } else {
        this.report({
          code: "INVALID_BOUND",
          message: `Cannot read the bound in '${type}'`,
          path,
          hint:
            "A field takes at most one lower bound (>= or >) and one upper bound (<= or <), each a plain number. " +
            "> and < are read for int, string, text, list and decimal(p,s), whose values come in whole steps; " +
            "for a float or a decimal without a scale, use >= and <=, or add a rule such as {\"check\": \"price > 0\"}.",
        });
        return;
      }
    }
    this.report({
      code: "UNKNOWN_TYPE",
      message: `Unknown type '${unknown}'`,
      path,
      hint: suggestion(unknown, known, "types"),
    });
  }

  private checkEntityTarget(target: string | undefined, path: string, verb: string): void {
    if (target !== undefined && this.entityNames.includes(target)) return;
    this.report({
      code: "UNKNOWN_REFERENCE",
      message: target === undefined ? `Field ${verb} no entity` : `Field ${verb} unknown entity '${target}'`,
      path,
      hint:
        target === undefined
          ? "Name the entity, e.g. ref(Customer) or list(Line)."
          : suggestion(target, [...this.entityNames, ...PRIMITIVE_TYPES], "entities"),
    });
  }

  private checkExpression(node: unknown, scope: Scope, path: string): void {
    this.walk(node, scope, path, new Set());
  }

  private walk(node: unknown, scope: Scope, path: string, reported: Set<string>): void {
    if (!node || typeof node !== "object") return;

    if ("$bind" in node && typeof node.$bind === "string") {
      this.checkBinding(node.$bind, scope, path, reported);
      return;
    }
    if (!("$expr" in node) || typeof node.$expr !== "string") return;

    const name = node.$expr;
    const args = "args" in node && Array.isArray(node.args) ? (node.args as unknown[]) : [];
    if (!this.callable.has(name) && !reported.has(`call:${name}`)) {
      reported.add(`call:${name}`);
      this.report({
        code: "UNKNOWN_FUNCTION",
        message: `Unknown function '${name}'`,
        path,
        hint: suggestion(name, this.functionNames, "functions and decision tables"),
      });
    }

    if (K1_ROW_AGGREGATES.includes(name) && args.length >= 2) {
      this.walk(args[0], scope, path, reported);
      const row = this.rowScope(args[0], scope);
      // A row of unknown shape (a list of scalars, an unresolved list) is not checked.
      if (row) this.walk(args[1], row, path, reported);
      args.slice(2).forEach((arg) => this.walk(arg, scope, path, reported));
      return;
    }
    args.forEach((arg) => this.walk(arg, scope, path, reported));
  }

  private rowScope(listNode: unknown, scope: Scope): Scope | undefined {
    if (!listNode || typeof listNode !== "object" || !("$bind" in listNode)) return undefined;
    const listName = listNode.$bind;
    if (typeof listName !== "string") return undefined;
    const element = scope.fields[listName]?.element;
    const target = element?.target ?? element?.type;
    const entity = target !== undefined ? (this.model.entities[target] ?? this.model.objectTypes[target]) : undefined;
    if (!entity) return undefined;
    return {
      label: `${target} (a row of ${scope.label}.${listName})`,
      fields: entity.fields,
      outer: scope,
      input: scope.input,
    };
  }

  private checkBinding(binding: string, scope: Scope, where: string, reported: Set<string>): void {
    const [root = "", next] = binding.split(/\.|\[/);
    if (OPEN_ROOTS.has(root) || reported.has(binding)) return;

    if (root === "record" || root === "input") {
      // `record[...]`, `input['x']`, and a bare root are not checked.
      if (next === undefined || !/^[A-Za-z_]\w*$/.test(next)) return;
      if (root === "record") {
        let top = scope;
        while (top.outer) top = top.outer;
        if (next in top.fields) return;
        reported.add(binding);
        this.unknownField(next, top, where);
        return;
      }
      if (!scope.input || next in scope.input.fields) return;
      reported.add(binding);
      const inputs = Object.keys(scope.input.fields);
      this.report({
        code: "UNKNOWN_FIELD",
        message: `'${next}' is not an input of action '${scope.input.action}'`,
        path: where,
        hint: inputs.length === 0
          ? `Action '${scope.input.action}' declares no input; add it under "input".`
          : suggestion(next, inputs, "inputs"),
      });
      return;
    }

    if (root in scope.fields) return;
    reported.add(binding);
    this.unknownField(root, scope, where);
  }

  private unknownField(name: string, scope: Scope, path: string): void {
    this.report({
      code: "UNKNOWN_FIELD",
      message: `'${name}' is not a field of ${scope.label}`,
      path,
      hint: suggestion(name, Object.keys(scope.fields), `fields of ${scope.label}`),
    });
  }

  /**
   * An index has to be one the database can build and a list can use. One that repeats an index the
   * table has anyway would cost every write and speed up no read.
   */
  private checkIndexes(entityName: string, entity: CompiledEntity): void {
    const seen = new Set<string>();
    entity.indexes?.forEach(({ fields }, position) => {
      const path = pointer("entities", entityName, "indexes", position);
      const refuse = (message: string, hint: string) => this.report({ code: "INDEX_INVALID", message, path, hint });
      if (entity.embedded) {
        refuse(`${entityName} is embedded, so it has no table to index`, "Index a field of the entity that holds it.");
        return;
      }
      const names = fields.map(({ field }) => field);
      for (const name of names) {
        const field = entity.fields[name];
        const why = field && this.notIndexable(field);
        if (why) refuse(`'${name}' of ${entityName} cannot be indexed: ${why}`, "Index the fields that lists are filtered and sorted by.");
        else if (!field && name !== entity.key && !AUDIT_FIELDS.includes(name)) {
          this.unknownField(name, { label: entityName, fields: entity.fields }, path);
        }
      }
      if (new Set(names).size < names.length) refuse(`An index of ${entityName} names a field twice`, "Name each field once.");

      const [only] = names;
      const field = entity.fields[only!];
      const reason = only === entity.key ? "the key" : field?.unique ? "unique" : field?.type === "ref" ? "a reference" : undefined;
      if (names.length === 1 && reason) {
        refuse(`'${only}' of ${entityName} has an index already, because it is ${reason}`, "Remove this index.");
      }
      const written = JSON.stringify(fields);
      if (seen.has(written)) refuse(`${entityName} declares the same index twice`, "Remove one of them.");
      seen.add(written);
    });
  }

  private notIndexable(field: FieldDefinition): string | undefined {
    if (field.type === "text") return "a long text does not fit into an index";
    if (field.type === "json" || field.type === "list" || (field.type === "ref" && this.model.entities[field.target ?? ""]?.embedded)) {
      return "it holds a document, not a value";
    }
    return undefined;
  }

  /**
   * States come from `workflow.states` when declared, otherwise from the values of the
   * state field when it is an enum. With neither, the states are whatever the
   * transitions name, so there is nothing to check against.
   */
  private checkStates(entityName: string, entity: CompiledEntity): void {
    const workflow = this.model.rawEntities[entityName]?.workflow;
    if (!workflow) return;
    const stateField = entity.fields[workflow.field ?? "status"];
    const states =
      workflow.states && workflow.states.length > 0
        ? workflow.states
        : stateField?.type === "enum"
          ? (stateField.values ?? [])
          : undefined;
    if (!states) return;

    const at = (...rest: (string | number)[]) => pointer("entities", entityName, "workflow", ...rest);
    const check = (state: unknown, path: string) => {
      if (typeof state !== "string" || states.includes(state)) return;
      this.report({
        code: "UNKNOWN_STATE",
        message: `'${state}' is not a state of the ${entityName} workflow`,
        path,
        hint: suggestion(state, states, "states"),
      });
    };

    for (const [transName, trans] of Object.entries(workflow.transitions ?? {})) {
      if (Array.isArray(trans.from)) {
        trans.from.forEach((s, i) => check(s, at("transitions", transName, "from", i)));
      } else {
        check(trans.from, at("transitions", transName, "from"));
      }
      check(trans.to, at("transitions", transName, "to"));
    }
    if (workflow.initial !== undefined) check(workflow.initial, at("initial"));
    (workflow.terminal ?? []).forEach((s, i) => check(s, at("terminal", i)));
    for (const [taskName, task] of Object.entries(workflow.tasks ?? {})) {
      if (isObject(task) && "state" in task) check(task.state, at("tasks", taskName, "state"));
    }
  }
}
