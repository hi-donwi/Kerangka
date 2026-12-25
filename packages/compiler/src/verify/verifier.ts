/**
 * Kerangka Static Verification Engine
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 *
 * Verifies workflows, decision tables, permissions, and events (PLAN.md §1731–1740 & §21).
 */

import { pointer, SourceLocator, suggestion } from "../diagnostics.js";
import { AccessRules, conditionsOf, listProblem, PERMISSION_OPERATIONS, roleNames, writtenFilter } from "../access.js";
import { CompilerDiagnostic, KIRDocument } from "../types.js";
import { fieldsRead } from "../computed.js";
import { roleGranted, screenRequirement } from "../navigation.js";

export interface VerificationResult {
  ok: boolean;
  findings: CompilerDiagnostic[];
  errors: CompilerDiagnostic[];
  warnings: CompilerDiagnostic[];
}

export interface NumericalInterval {
  min: number;
  minInclusive: boolean;
  max: number;
  maxInclusive: boolean;
}

/**
 * Parses a numerical cell string (e.g. "<= 10", "> 5", "[10..20]", "(5..15)") into an interval.
 */
function parseNumericalCell(cell: unknown): NumericalInterval | null {
  if (typeof cell === "number") {
    return { min: cell, minInclusive: true, max: cell, maxInclusive: true };
  }
  if (typeof cell !== "string") return null;

  const trimmed = cell.trim();
  if (trimmed === "-" || trimmed === "") {
    return { min: -Infinity, minInclusive: true, max: Infinity, maxInclusive: true };
  }

  // Bracket range: [10..20], (5..15], [0..100)
  const rangeMatch = trimmed.match(/^([[(])\s*([0-9.-]+)\s*\.\.\s*([0-9.-]+)\s*([\])])$/);
  if (rangeMatch) {
    const [, leftBracket, minStr, maxStr, rightBracket] = rangeMatch;
    return {
      min: Number(minStr),
      minInclusive: leftBracket === "[",
      max: Number(maxStr),
      maxInclusive: rightBracket === "]",
    };
  }

  // Comparisons: <= 10, < 10, >= 10, > 10
  if (trimmed.startsWith("<=")) {
    const val = Number(trimmed.slice(2).trim());
    if (!isNaN(val)) return { min: -Infinity, minInclusive: true, max: val, maxInclusive: true };
  }
  if (trimmed.startsWith("<")) {
    const val = Number(trimmed.slice(1).trim());
    if (!isNaN(val)) return { min: -Infinity, minInclusive: true, max: val, maxInclusive: false };
  }
  if (trimmed.startsWith(">=")) {
    const val = Number(trimmed.slice(2).trim());
    if (!isNaN(val)) return { min: val, minInclusive: true, max: Infinity, maxInclusive: true };
  }
  if (trimmed.startsWith(">")) {
    const val = Number(trimmed.slice(1).trim());
    if (!isNaN(val)) return { min: val, minInclusive: false, max: Infinity, maxInclusive: true };
  }

  const exactNum = Number(trimmed);
  if (!isNaN(exactNum)) {
    return { min: exactNum, minInclusive: true, max: exactNum, maxInclusive: true };
  }

  return null;
}

/** Checks whether two numerical intervals overlap. */
function intervalsOverlap(a: NumericalInterval, b: NumericalInterval): boolean {
  if (a.max < b.min || b.max < a.min) return false;
  if (a.max === b.min && (!a.maxInclusive || !b.minInclusive)) return false;
  if (b.max === a.min && (!b.maxInclusive || !a.minInclusive)) return false;
  return true;
}

/**
 * Verifies decision tables for gaps and overlapping rows.
 */
export function verifyDecisionTables(
  decisions: Record<string, unknown> | undefined,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  if (!decisions) return findings;

  for (const [tableName, tableRaw] of Object.entries(decisions)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const table = tableRaw as any;
    if (!table || typeof table !== "object") continue;

    // A versioned table (§5.12) carries its rows per period, so each period is
    // analysed as the table it is: overlaps and gaps are per period, not across them.
    if (Array.isArray(table.versions) && table.versions.length > 0) {
      table.versions.forEach((version: unknown, index: number) => {
        const period = (version ?? {}) as Record<string, unknown>;
        const from = typeof period.validFrom === "string" ? period.validFrom : `#${index + 1}`;
        const to = typeof period.validTo === "string" ? ` to ${period.validTo}` : "";
        findings.push(
          ...analyzeRows(
            { ...table, rows: period.rows ?? period.rules, versions: undefined },
            pointer("decisions", tableName, "versions", String(index)),
            `Decision table '${tableName}' version ${from}${to}`,
            locator
          )
        );
      });
      continue;
    }

    findings.push(...analyzeRows(table, pointer("decisions", tableName), `Decision table '${tableName}'`, locator));
  }

  return findings;
}

/** Overlapping rows, catch-all rows, and numerical gaps in one table. */
function analyzeRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  table: any,
  tablePtr: string,
  label: string,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  {
    const hitPolicy = table.hitPolicy || "first";
    const inputs: Array<{ name: string; type?: string }> = Array.isArray(table.inputs) ? table.inputs : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // Canonical IR keeps rows keyed by column name; a host-built table may pass `rules`.
    const rules: Array<{ inputs: any[]; outputs: Record<string, unknown> }> = Array.isArray(table.rules)
      ? table.rules
      : Array.isArray(table.rows)
        ? table.rows.map((row: any, index: number) => ({
            id: `row-${index + 1}`,
            inputs: inputs.map((col) => (row?.[col.name] === undefined ? "-" : row[col.name])),
            outputs: row ?? {},
          }))
        : [];

    const tablePos = locator?.locate(tablePtr);

    if (inputs.length > 0 && rules.length === 0) {
      findings.push({
        severity: "error",
        code: "DECISION_EMPTY_TABLE",
        message: `${label} declares inputs but contains no rules.`,
        path: tablePtr,
        line: tablePos?.line,
        column: tablePos?.column,
        hint: `Add rules to ${label} or specify a default output.`,
      });
      return findings;
    }

    // Check for catch-all default row ("-" in all input cells)
    const hasCatchAll = rules.some((r) =>
      Array.isArray(r.inputs) && r.inputs.every((cell) => cell === "-" || cell === "" || cell === undefined || cell === null)
    );

    // 1. Overlapping rows check (especially significant for "unique" hit policy)
    for (let i = 0; i < rules.length; i++) {
      for (let j = i + 1; j < rules.length; j++) {
        const ruleA = rules[i]!;
        const ruleB = rules[j]!;

        let allColumnsOverlap = true;
        for (let colIdx = 0; colIdx < inputs.length; colIdx++) {
          const cellA = ruleA.inputs?.[colIdx];
          const cellB = ruleB.inputs?.[colIdx];

          // Wildcard cell matches everything
          if (cellA === "-" || cellA === undefined || cellB === "-" || cellB === undefined) {
            continue;
          }

          // Check numerical intervals
          const intA = parseNumericalCell(cellA);
          const intB = parseNumericalCell(cellB);
          if (intA && intB) {
            if (!intervalsOverlap(intA, intB)) {
              allColumnsOverlap = false;
              break;
            }
            continue;
          }

          // String / categorical equality
          const strA = String(cellA).trim().replace(/^['"]|['"]$/g, "");
          const strB = String(cellB).trim().replace(/^['"]|['"]$/g, "");
          if (strA !== strB) {
            allColumnsOverlap = false;
            break;
          }
        }

        // A specific row next to a catch-all row is how a table expresses "this tier
        // gets a different answer": under 'first' the specific row shadows the
        // catch-all, which is the point. Under 'unique' both really do match, so the
        // finding stays an error there.
        const wildcards = (rule: { inputs?: unknown[] }) =>
          Array.isArray(rule.inputs)
            ? rule.inputs.every(
                (cell) => cell === "-" || cell === "" || cell === undefined || cell === null
              )
            : false;
        if (allColumnsOverlap && hitPolicy !== "unique" && wildcards(ruleA) !== wildcards(ruleB)) {
          allColumnsOverlap = false;
        }

        if (allColumnsOverlap) {
          const ruleBPtr = `${tablePtr}/rules/${j}`;
          const ruleBPos = locator?.locate(ruleBPtr);
          const isUniquePolicy = hitPolicy === "unique";
          findings.push({
            severity: isUniquePolicy ? "error" : "warning",
            code: "DECISION_OVERLAPPING_ROWS",
            message: `${label} has overlapping rules: rule #${i + 1} and rule #${j + 1} can match the same inputs.`,
            path: ruleBPtr,
            line: ruleBPos?.line,
            column: ruleBPos?.column,
            hint: isUniquePolicy
              ? `Under 'unique' hit policy, rules must be mutually exclusive. Refine conditions or change hit policy to 'first'.`
              : `Rule #${i + 1} will always shadow rule #${j + 1} under 'first' hit policy.`,
          });
        }
      }
    }

    // 2. Numerical gap check
    if (!hasCatchAll && inputs.length === 1) {
      const col = inputs[0]!;
      const intervals: NumericalInterval[] = [];
      let allNumerical = true;

      for (const rule of rules) {
        const cell = rule.inputs?.[0];
        const intv = parseNumericalCell(cell);
        if (intv) {
          intervals.push(intv);
        } else {
          allNumerical = false;
          break;
        }
      }

      if (allNumerical && intervals.length > 0) {
        // Sort intervals by min
        intervals.sort((a, b) => a.min - b.min);

        // Check if starts at -Infinity
        const first = intervals[0]!;
        if (first.min > -Infinity && first.min > 0) {
          findings.push({
            severity: "error",
            code: "DECISION_TABLE_GAP",
            message: `${label} has a gap: input values below ${first.min} are not covered by any rule.`,
            path: tablePtr,
            line: tablePos?.line,
            column: tablePos?.column,
            hint: `Add a rule covering '${col.name} < ${first.min}' or add a default '-' row.`,
          });
        }

        // Check between intervals
        for (let k = 0; k < intervals.length - 1; k++) {
          const curr = intervals[k]!;
          const next = intervals[k + 1]!;
          if (curr.max < next.min) {
            findings.push({
              severity: "error",
              code: "DECISION_TABLE_GAP",
              message: `${label} has a gap between ${curr.max} and ${next.min}: no rule matches this range.`,
              path: tablePtr,
              line: tablePos?.line,
              column: tablePos?.column,
              hint: `Add a rule for the range between ${curr.max} and ${next.min}, or add a default '-' row.`,
            });
          }
        }
      }
    }
  }

  return findings;
}

/**
 * Verifies workflows for dead-end states, unreachable states, and unrunnable transitions.
 */
export function verifyWorkflows(
  entities: Record<string, unknown> | undefined,
  appRoles: string[] = [],
  locator?: SourceLocator,
  access?: unknown
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  if (!entities) return findings;

  for (const [entityName, entityRaw] of Object.entries(entities)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entity = entityRaw as any;
    const workflow = entity?.workflow;
    if (!workflow || typeof workflow !== "object") continue;

    const states: string[] = Array.isArray(workflow.states) ? workflow.states : [];
    const initial: string | undefined = workflow.initial;
    const terminal: string[] = Array.isArray(workflow.terminal) ? workflow.terminal : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const transitions: Record<string, any> = workflow.transitions || {};

    const workflowPtr = pointer("entities", entityName, "workflow");
    const workflowPos = locator?.locate(workflowPtr);

    // Build transition graph: fromState -> Set<toState>
    const outgoing = new Map<string, Set<string>>();
    const incoming = new Map<string, Set<string>>();
    for (const state of states) {
      outgoing.set(state, new Set());
      incoming.set(state, new Set());
    }

    for (const [transName, transDef] of Object.entries(transitions)) {
      const transPtr = pointer("entities", entityName, "workflow", "transitions", transName);
      const transPos = locator?.locate(transPtr);

      const fromList: string[] = Array.isArray(transDef.from)
        ? transDef.from
        : typeof transDef.from === "string"
        ? [transDef.from]
        : [];
      const toState: string = transDef.to;

      // Role check: does transition have roles that exist in app?
      if (Array.isArray(transDef.roles)) {
        if (transDef.roles.length === 0) {
          findings.push({
            severity: "error",
            code: "WORKFLOW_UNRUNNABLE_TRANSITION",
            ...nobodyRuns(`Transition '${transName}' on '${entityName}'`, access, JSON.stringify(appRoles[0] ?? "admin")),
            path: transPtr,
            line: transPos?.line,
            column: transPos?.column,
          });
        } else {
          for (const role of transDef.roles) {
            if (isUnknownRole(role, appRoles)) {
              findings.push({
                severity: "error",
                code: "WORKFLOW_INVALID_ROLE",
                message: `Transition '${transName}' on '${entityName}' references unknown role '${role}'.`,
                path: transPtr,
                line: transPos?.line,
                column: transPos?.column,
                hint: `Declare role '${role}' in the app's top-level 'roles' list.`,
              });
            }
          }
        }
      }

      for (const fromState of fromList) {
        outgoing.get(fromState)?.add(toState);
        incoming.get(toState)?.add(fromState);
      }
    }

    // 1. Dead-end states check (state has 0 outgoing transitions but is NOT declared in terminal)
    const explicitTerminal = workflow.terminal || workflow.final;
    if (Array.isArray(explicitTerminal) && explicitTerminal.length > 0) {
      for (const state of states) {
        const outCount = outgoing.get(state)?.size || 0;
        const isTerminal = explicitTerminal.includes(state);

        if (outCount === 0 && !isTerminal) {
          const statePtr = pointer("entities", entityName, "workflow", "states");
          const statePos = locator?.locate(statePtr);
          findings.push({
            severity: "error",
            code: "WORKFLOW_DEAD_END_STATE",
            message: `State '${state}' in '${entityName}.workflow' is a dead-end: it has no outgoing transitions and is not declared in 'terminal'.`,
            path: statePtr,
            line: statePos?.line,
            column: statePos?.column,
            hint: `Add an outgoing transition from '${state}', or declare it in 'terminal: [...]'.`,
          });
        }
      }
    }

    // 2. Unreachable states check (states not reachable from initial)
    if (initial && states.includes(initial)) {
      const reachable = new Set<string>();
      const queue = [initial];
      reachable.add(initial);

      while (queue.length > 0) {
        const curr = queue.shift()!;
        const neighbors = outgoing.get(curr);
        if (neighbors) {
          for (const next of neighbors) {
            if (!reachable.has(next)) {
              reachable.add(next);
              queue.push(next);
            }
          }
        }
      }

      for (const state of states) {
        if (!reachable.has(state)) {
          const statePtr = pointer("entities", entityName, "workflow", "states");
          const statePos = locator?.locate(statePtr);
          findings.push({
            severity: "error",
            code: "WORKFLOW_UNREACHABLE_STATE",
            message: `State '${state}' in '${entityName}.workflow' is unreachable from initial state '${initial}'.`,
            path: statePtr,
            line: statePos?.line,
            column: statePos?.column,
            hint: `Add a transition leading to '${state}', or remove it from 'states'.`,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * A role that the model does not register, which is a misspelled one as a rule: nobody has it. A
 * model without a list registers none. `system` is who the host is when it runs a timer or a
 * schedule, so it needs no entry.
 */
function isUnknownRole(role: unknown, appRoles: string[]): role is string {
  return typeof role === "string" && appRoles.length > 0 && role !== "system" && !appRoles.includes(role);
}

/** `read, update and delete`. */
function listed(words: readonly string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * Whether a read filter or a guard looks at who asks. One that hides archived records does not. A
 * filter is compiled to `["actor", "id"]`, a guard to `{ "$bind": "actor.id" }`.
 */
function readsActor(condition: unknown): boolean {
  if (typeof condition === "string") return /\bactor\b/.test(condition);
  if (Array.isArray(condition)) return condition[0] === "actor" || condition.some((part) => typeof part === "object" && readsActor(part));
  if (!isRecord(condition)) return false;
  return typeof condition.$bind === "string" ? /^actor\b/.test(condition.$bind) : readsActor(condition.args);
}

/**
 * The operations of an entity that every caller may do, whatever its roles (ADR-0044): neither
 * the permissions, nor an action of that name (ADR-0064), nor a read filter says who. What the
 * model gives to `everyone` is said (ADR-0069).
 */
function openOperations(entity: Record<string, unknown>): string[] {
  const permissions = isRecord(entity.permissions) ? entity.permissions : {};
  const actions = isRecord(entity.actions) ? entity.actions : {};
  const everyone = Array.isArray(entity.everyone) ? entity.everyone : [];
  return PERMISSION_OPERATIONS.filter((operation) => {
    if (Object.hasOwn(permissions, operation) || everyone.includes(operation)) return false;
    if (operation === "read") return !readsActor(entity.readFilter);
    const action = actions[operation];
    return !(isRecord(action) && saysWho(action));
  });
}

/** Whether an action or a transition says who may run it, even if that is everyone or nobody. */
function saysWho(operation: Record<string, unknown>): boolean {
  return Array.isArray(operation.roles) || operation.everyone === true;
}

/** Why nobody can run `what`, whose list of roles is empty. A closed model has one where it says nothing. */
function nobodyRuns(what: string, access: unknown, example: string): Pick<CompilerDiagnostic, "message" | "hint"> {
  return access === "closed"
    ? {
        message: `${what} names no role, and the model is closed, so nobody can run it.`,
        hint: `Name the roles, such as "roles": [${example}]. Write "roles": "everyone" to open it, or ["system"] if only a timer or a policy runs it.`,
      }
    : {
        message: `${what} has an empty list of roles, so nobody can run it.`,
        hint: `Name the roles, such as "roles": [${example}], or leave 'roles' out to let everyone run it.`,
      };
}

/**
 * Conditions for `read` that a list cannot evaluate. They hold for a record on its own, and the
 * roles that have them cannot list (ADR-0072).
 */
function verifyListedReads(entities: Record<string, unknown>, locator?: SourceLocator): CompilerDiagnostic[] {
  return Object.entries(entities).flatMap(([name, entity]) => {
    if (!isRecord(entity) || !isRecord(entity.permissions)) return [];
    const fields = isRecord(entity.fields) ? entity.fields : {};
    const conditions = conditionsOf(entity.permissions.read);
    const problem = conditions.map(([, condition]) => listProblem(condition, fields)).find((found) => found !== undefined);
    if (!problem) return [];
    const path = pointer("entities", name, "permissions", "read");
    const position = locator?.locate(path);
    return {
      severity: "warning" as const,
      code: "PERMISSION_READ_NOT_LISTED",
      message: `${listed(conditions.map(([role]) => `'${role}'`))} may read one '${name}' at a time, and cannot list them: a condition ${problem}.`,
      path,
      line: position?.line,
      column: position?.column,
      hint: "Compare fields, literals, attributes of the actor and now(), such as \"ownerId == actor.id\", to let a list apply it.",
    };
  });
}

/**
 * What `permissions` of a field leave open (ADR-0076): a field that is hidden, and that a caller who
 * cannot see it may still set, and a computed field that shows what it is computed from.
 */
function verifyFieldPermissions(
  entityName: string,
  entity: Record<string, unknown>,
  example: string,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const fields = Object.entries(isRecord(entity.fields) ? entity.fields : {}).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));
  const answers = (field: Record<string, unknown>, operation: string) =>
    (isRecord(field.permissions) && Object.hasOwn(field.permissions, operation)) || (Array.isArray(field.everyone) && field.everyone.includes(operation));
  const hidden = new Set(fields.filter(([, field]) => isRecord(field.permissions) && Object.hasOwn(field.permissions, "read")).map(([name]) => name));
  const state = isRecord(entity.workflow) ? (entity.workflow.field ?? "status") : undefined;
  const warn = (code: string, field: string, message: string, hint: string): CompilerDiagnostic => {
    const path = pointer("entities", entityName, "fields", field);
    const position = locator?.locate(path);
    return { severity: "warning", code, message, path, line: position?.line, column: position?.column, hint };
  };

  return fields.flatMap(([name, field]) => {
    if (field.compute !== undefined) {
      const shown = [...fieldsRead(field.compute)].filter((read) => hidden.has(read));
      if (shown.length === 0 || answers(field, "read")) return [];
      return warn(
        "PERMISSION_FIELD_DERIVED",
        name,
        `'${entityName}.${name}' is computed from ${shown.map((read) => `'${read}'`).join(" and ")}, which not every reader of the record may read, and says nothing about who may read it.`,
        `Name the roles there as well, such as "permissions": { "read": [${example}] }, or write "read": "everyone" if the result may be seen.`
      );
    }
    if (!hidden.has(name) || name === state || field.system === true) return [];
    const open = ["create", "update"].filter((operation) => !answers(field, operation) && !closedTo(entity, operation));
    if (open.length === 0) return [];
    return warn(
      "PERMISSION_FIELD_SET_UNREAD",
      name,
      `A caller who may not read '${entityName}.${name}' may still set it when they ${open.join(" or ")} the record, because nothing says who may.`,
      `Name the roles there as well, such as "${open[0]}": [${example}], or write "${open[0]}": "everyone" if that is meant.`
    );
  });
}

/** Whether nobody may do the operation, so that it is no way to set a field. */
function closedTo(entity: Record<string, unknown>, operation: string): boolean {
  const grant = isRecord(entity.permissions) ? entity.permissions[operation] : undefined;
  return Array.isArray(grant) && grant.length === 0;
}

/**
 * Conditions that ask `actor.roles` for a role that another role includes. Whoever has only the
 * other role does not have this one, because including a role gives its grants and not its name.
 */
function verifyIncludedRoles(doc: KIRDocument | Record<string, unknown>, locator?: SourceLocator): CompilerDiagnostic[] {
  const rules = new AccessRules(doc.roleDefinitions, false);
  const includers = new Map(
    roleNames(doc.roleDefinitions)
      .map((role) => [role, rules.widen([role]).slice(1)] as const)
      .filter(([, by]) => by.length > 0)
  );
  if (includers.size === 0) return [];

  const findings = new Map<string, CompilerDiagnostic>();
  const report = (role: string, path: string[]) => {
    const at = pointer(...path);
    const position = locator?.locate(at);
    const by = includers.get(role)!;
    findings.set(`${at} ${role}`, {
      severity: "warning",
      code: "PERMISSION_INCLUDED_ROLE_MISSED",
      message: `A condition asks whether the caller has the role '${role}'. ${listed(by.map((name) => `'${name}'`))} ${by.length > 1 ? "include" : "includes"} it, but a caller with only that role does not have '${role}'.`,
      path: at,
      line: position?.line,
      column: position?.column,
      hint: `Ask for those roles as well, or name the roles under "permissions" or "roles", where an included role counts.`,
    });
  };
  const isRoles = (node: unknown) =>
    (isRecord(node) && node.$bind === "actor.roles") || (Array.isArray(node) && node[0] === "actor" && node[1] === "roles");
  const visit = (node: unknown, path: string[]): void => {
    if (typeof node === "string") {
      if (!/\bactor\s*\.\s*roles\b/.test(node)) return;
      for (const [, , text] of node.matchAll(/(['"])(.*?)\1/g)) if (includers.has(text!)) report(text!, path);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const parts = Array.isArray(node) ? node : Array.isArray((node as { args?: unknown }).args) ? (node as { args: unknown[] }).args : [];
    if (parts.some(isRoles)) {
      for (const part of parts) {
        const value = isRecord(part) ? part.literal : Array.isArray(part) && part[0] === "literal" ? part[1] : part;
        if (typeof value === "string" && includers.has(value)) report(value, path);
      }
    }
    // The parts of a condition have no place of their own in the document.
    const condition = Array.isArray(node) ? typeof node[0] === "string" : "$expr" in node;
    for (const [key, value] of Object.entries(node)) visit(value, condition || key === "args" ? path : [...path, key]);
  };
  for (const [name, entity] of Object.entries(isRecord(doc.entities) ? doc.entities : {})) {
    visit(isRecord(entity) ? { ...entity, readFilter: writtenFilter(entity) } : entity, ["entities", name]);
  }
  return [...findings.values()];
}

/** The actions and transitions of an entity. `create`, `update` and `delete` are operations. */
function runnable(entityName: string, entity: Record<string, unknown>): ["action" | "transition", string, Record<string, unknown>, string][] {
  const actions = isRecord(entity.actions) ? entity.actions : {};
  const transitions = isRecord(entity.workflow) && isRecord(entity.workflow.transitions) ? entity.workflow.transitions : {};
  return [
    ...Object.entries(actions)
      .filter(([name]) => !(PERMISSION_OPERATIONS as readonly string[]).includes(name))
      .map(([name, action]) => ["action", name, action, pointer("entities", entityName, "actions", name)] as const),
    ...Object.entries(transitions).map(
      ([name, transition]) => ["transition", name, transition, pointer("entities", entityName, "workflow", "transitions", name)] as const
    ),
  ].flatMap(([kind, name, declared, path]) => (isRecord(declared) ? [[kind, name, declared, path]] : []));
}

/**
 * Verifies permissions: actions that no role can execute, roles that nobody has or that can do
 * nothing, and operations that a model with roles leaves open to everyone.
 */
export function verifyPermissions(
  doc: KIRDocument | Record<string, unknown>,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  const appRoles: string[] = Array.isArray(doc.roles) ? doc.roles : [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const entities = (doc.entities || {}) as Record<string, any>;

  const activeRoles = new Set<string>();
  const open: CompilerDiagnostic[] = [];
  const example = JSON.stringify(appRoles[0] ?? "admin");
  const known = (roles: string[], path: string, where: string) => {
    for (const role of roles) {
      if (!isUnknownRole(role, appRoles)) continue;
      const position = locator?.locate(path);
      findings.push({
        severity: "error",
        code: "PERMISSION_UNKNOWN_ROLE",
        message: `${where} names the role '${role}', which 'roles' does not list.`,
        path,
        line: position?.line,
        column: position?.column,
        hint: suggestion(role, appRoles, "roles"),
      });
    }
  };

  for (const [entityName, entity] of Object.entries(entities)) {
    const operations = entity.embedded ? [] : openOperations(entity);
    if (operations.length > 0) {
      const path = pointer("entities", entityName, ...(entity.permissions ? ["permissions"] : []));
      const position = locator?.locate(path);
      open.push({
        severity: "warning",
        code: "PERMISSION_OPERATION_OPEN",
        message: `Every caller may ${listed(operations)} '${entityName}', because nothing says who may.`,
        path,
        line: position?.line,
        column: position?.column,
        hint: `Name the roles under "permissions", such as "${operations[0]}": [${example}]. An empty list closes it, and "everyone" says that it is meant to be open.`,
      });
    }
    for (const [kind, name, declared, path] of runnable(entityName, entity)) {
      if (saysWho(declared) || readsActor(declared.when)) continue;
      const position = locator?.locate(path);
      open.push({
        severity: "warning",
        code: "PERMISSION_OPERATION_OPEN",
        message: `Every caller may run the ${kind} '${entityName}.${name}', because nothing says who may.`,
        path,
        line: position?.line,
        column: position?.column,
        hint: `Name the roles, such as "roles": [${example}], or write "roles": "everyone" if that is meant.`,
      });
    }

    for (const [fieldName, field] of Object.entries(isRecord(entity.fields) ? entity.fields : {})) {
      const granted = isRecord(field) && isRecord(field.permissions) ? Object.entries(field.permissions) : [];
      for (const [operation, grant] of granted) {
        const roles = Array.isArray(grant) ? grant : isRecord(grant) ? Object.keys(grant) : [];
        const path = pointer("entities", entityName, "fields", fieldName, "permissions", operation);
        known(roles, path, `The permission to ${operation} '${entityName}.${fieldName}'`);
      }
    }
    findings.push(...verifyFieldPermissions(entityName, entity, example, locator));

    const actions = entity.actions || {};
    for (const [actionName, actionDef] of Object.entries(actions)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a = actionDef as any;
      const actionPtr = pointer("entities", entityName, "actions", actionName);
      const actionPos = locator?.locate(actionPtr);

      if (Array.isArray(a.roles)) {
        if (a.roles.length === 0) {
          findings.push({
            severity: "error",
            code: "PERMISSION_ACTION_NO_ROLE",
            ...nobodyRuns(`Action '${entityName}.${actionName}'`, doc.access, example),
            path: actionPtr,
            line: actionPos?.line,
            column: actionPos?.column,
          });
        } else {
          for (const r of a.roles) {
            activeRoles.add(r);
          }
          known(a.roles, `${actionPtr}/roles`, `Action '${entityName}.${actionName}'`);
        }
      }
    }

    const workflow = entity.workflow;
    if (workflow && workflow.transitions) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const transDef of Object.values(workflow.transitions) as any[]) {
        if (Array.isArray(transDef.roles)) {
          for (const r of transDef.roles) {
            activeRoles.add(r);
          }
        }
      }
    }

    const perms = entity.permissions;
    if (perms && typeof perms === "object") {
      for (const [operation, val] of Object.entries(perms)) {
        const granted = Array.isArray(val) ? val : isRecord(val) ? Object.keys(val) : [];
        known(granted, pointer("entities", entityName, "permissions", operation), `The permission to ${operation} '${entityName}'`);
        if (Array.isArray(val)) {
          for (const r of val) {
            if (typeof r === "string") activeRoles.add(r);
          }
        } else if (val && typeof val === "object") {
          for (const r of Object.keys(val)) {
            activeRoles.add(r);
          }
        }
      }
    }
  }

  findings.push(...verifyListedReads(entities, locator));

  // A model that names no role has no access control to complete.
  if (appRoles.length > 0 || activeRoles.size > 0) findings.push(...open);

  // Check roles that can do nothing
  for (const role of appRoles) {
    if (!activeRoles.has(role) && role !== "admin") {
      const rolePtr = pointer("roles");
      const rolePos = locator?.locate(rolePtr);
      findings.push({
        severity: "warning",
        code: "PERMISSION_ROLE_CAN_DO_NOTHING",
        message: `Role '${role}' is declared in the app but has no actions or transitions assigned to it.`,
        path: rolePtr,
        line: rolePos?.line,
        column: rolePos?.column,
        hint: `Assign permissions/roles to '${role}', or remove it from the 'roles' list.`,
      });
    }
  }

  return findings;
}

/**
 * Verifies that every policy runs an action or transition that actually exists, on a record.
 * A policy pointing at a missing operation does nothing at run time but leave a line in a log,
 * so it is an error here. One without a `target` is a warning, because a host of the sidecar may
 * run it on the record in its input.
 */
export function verifyPolicyTargets(
  doc: KIRDocument | Record<string, unknown>,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  const policies = doc.policies;
  const entities = (doc.entities ?? {}) as Record<string, any>;

  if (!policies || typeof policies !== "object") return findings;

  for (const [policyName, policyDef] of Object.entries(policies) as [string, any][]) {
    const target = policyDef?.run;
    if (typeof target !== "string" || !target.includes(".")) continue;

    const [entityName, opName] = target.split(".", 2) as [string, string];
    const entity = entities[entityName];
    if (!entity) {
      const policyPtr = pointer("policies", policyName, "run");
      const policyPos = locator?.locate(policyPtr);
      findings.push({
        severity: "error",
        code: "POLICY_UNKNOWN_ACTION",
        message: `Policy '${policyName}' runs '${target}', but entity '${entityName}' does not exist.`,
        path: policyPtr,
        line: policyPos?.line,
        column: policyPos?.column,
        hint: `Declare entity '${entityName}' or correct the policy target.`,
      });
      continue;
    }

    const isAction = Boolean(entity.actions?.[opName]);
    const isTransition = Boolean(entity.workflow?.transitions?.[opName]);
    if (!isAction && !isTransition) {
      const policyPtr = pointer("policies", policyName, "run");
      const policyPos = locator?.locate(policyPtr);
      findings.push({
        severity: "error",
        code: "POLICY_UNKNOWN_ACTION",
        message: `Policy '${policyName}' runs '${target}', but '${entityName}' has no action or transition named '${opName}'.`,
        path: policyPtr,
        line: policyPos?.line,
        column: policyPos?.column,
        hint: `Declare action '${entityName}.${opName}' or correct the policy target.`,
      });
    } else if (opName !== "create" && policyDef.target === undefined) {
      const policyPtr = pointer("policies", policyName);
      const policyPos = locator?.locate(policyPtr);
      findings.push({
        severity: "warning",
        code: "POLICY_NO_TARGET",
        message: `Policy '${policyName}' runs '${target}' and names no ${entityName} to run it on.`,
        path: policyPtr,
        line: policyPos?.line,
        column: policyPos?.column,
        hint: `Add "target" with the key of the record, such as "event.data.id".`,
      });
    }
  }

  return findings;
}

/**
 * Verifies events and policies: orphan emitted events and orphan listened events.
 */
export function verifyEvents(
  doc: KIRDocument | Record<string, unknown>,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  const emittedEvents = new Set<string>();
  const listenedEvents = new Set<string>();

  // Collect declared events
  if (doc.events && typeof doc.events === "object") {
    for (const evtName of Object.keys(doc.events)) {
      emittedEvents.add(evtName);
    }
  }

  // Collect emissions from entities
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const entities = (doc.entities || {}) as Record<string, any>;
  for (const entity of Object.values(entities)) {
    // Actions
    if (entity.actions) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const action of Object.values(entity.actions) as any[]) {
        if (Array.isArray(action.emit)) {
          for (const e of action.emit) {
            const name = typeof e === "string" ? e : e.name || e.event;
            if (name) emittedEvents.add(name);
          }
        }
      }
    }
    // Workflow transitions
    if (entity.workflow?.transitions) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const trans of Object.values(entity.workflow.transitions) as any[]) {
        if (Array.isArray(trans.emit)) {
          for (const e of trans.emit) {
            const name = typeof e === "string" ? e : e.name || e.event;
            if (name) emittedEvents.add(name);
          }
        }
      }
    }
  }

  // Collect policy listeners
  if (doc.policies && typeof doc.policies === "object") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [policyName, policyDef] of Object.entries(doc.policies) as [string, any][]) {
      const onEvent = policyDef?.on;
      if (typeof onEvent === "string") {
        listenedEvents.add(onEvent);
        // A policy may name the event bare or qualified by its owning context
        // (`orders.OrderPlaced`); the emitted event carries the bare type.
        const bareEvent = onEvent.includes(".") ? onEvent.slice(onEvent.lastIndexOf(".") + 1) : onEvent;
        if (!emittedEvents.has(onEvent) && !emittedEvents.has(bareEvent)) {
          const policyPtr = pointer("policies", policyName);
          const policyPos = locator?.locate(policyPtr);
          findings.push({
            severity: "error",
            code: "EVENT_ORPHAN_LISTENER",
            message: `Policy '${policyName}' listens for event '${onEvent}', but no entity or context emits it.`,
            path: policyPtr,
            line: policyPos?.line,
            column: policyPos?.column,
            hint: `Ensure an action or transition emits '${onEvent}', or correct the event name.`,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * Top-level static verification function for a Kerangka model.
 */
/**
 * Verifies effective-dated periods (PLAN.md §5.12): a rule or decision table that
 * declares `versions` resolves to the version whose period contains the effective
 * date, so a period that overlaps, leaves a gap, or is written out of order changes
 * results without saying so.
 */
export function verifyEffectiveDated(
  doc: KIRDocument | Record<string, unknown>,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  const document = doc as {
    decisions?: Record<string, unknown>;
    entities?: Record<string, { fields?: Record<string, unknown>; rules?: unknown[] }>;
  };

  for (const [tableName, raw] of Object.entries(document.decisions ?? {})) {
    const table = raw as {
      effectiveDate?: string;
      rows?: unknown;
      versions?: unknown;
    };
    if (Array.isArray(table.rows) && Array.isArray(table.versions)) {
      findings.push({
        severity: "error",
        code: "EFFECTIVE_AMBIGUOUS_ROWS",
        message: `Decision table '${tableName}' declares both 'rows' and 'versions'.`,
        path: pointer("decisions", tableName),
        line: locator?.locate(pointer("decisions", tableName))?.line,
        column: locator?.locate(pointer("decisions", tableName))?.column,
        hint: "A versioned table takes its rows from the applicable period; move the rows into a version.",
      });
    }
    findings.push(
      ...verifyPeriods(
        table.versions,
        pointer("decisions", tableName, "versions"),
        `Decision table '${tableName}'`,
        locator
      )
    );
  }

  for (const [entityName, entity] of Object.entries(document.entities ?? {})) {
    const fieldNames = new Set(Object.keys(entity.fields ?? {}));
    for (const [i, raw] of (entity.rules ?? []).entries()) {
      const rule = raw as {
        id?: string;
        effectiveDate?: string;
        versions?: unknown;
      };
      const at = pointer("entities", entityName, "rules", i);
      const label = `Rule '${rule.id ?? i + 1}' of ${entityName}`;

      if (rule.effectiveDate && !fieldNames.has(rule.effectiveDate)) {
        const pos = locator?.locate(`${at}/effectiveDate`);
        findings.push({
          severity: "error",
          code: "EFFECTIVE_DATE_UNKNOWN_FIELD",
          message: `${label} selects versions by '${rule.effectiveDate}', which ${entityName} does not declare.`,
          path: `${at}/effectiveDate`,
          line: pos?.line,
          column: pos?.column,
          hint: `Declare the field, or drop effectiveDate so the date of the run selects the version.`,
        });
      }

      findings.push(...verifyPeriods(rule.versions, `${at}/versions`, label, locator));
    }
  }

  return findings;
}

interface VersionPeriod {
  validFrom?: unknown;
  validTo?: unknown;
}

/** One ordered list of periods: valid dates, no overlap, no gap, no duplicate start. */
function verifyPeriods(
  raw: unknown,
  at: string,
  label: string,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  if (raw === undefined) return findings;

  if (!Array.isArray(raw)) {
    const pos = locator?.locate(at);
    findings.push({
      severity: "error",
      code: "EFFECTIVE_VERSIONS_MALFORMED",
      message: `${label} declares 'versions', which is not a list of periods.`,
      path: at,
      line: pos?.line,
      column: pos?.column,
      hint: "Each version is an object with validFrom and optional validTo.",
    });
    return findings;
  }

  if (raw.length === 0) {
    const pos = locator?.locate(at);
    findings.push({
      severity: "error",
      code: "EFFECTIVE_VERSIONS_EMPTY",
      message: `${label} declares 'versions' but lists no period, so nothing ever applies.`,
      path: at,
      line: pos?.line,
      column: pos?.column,
      hint: "Add a version, or drop 'versions' and declare the check or rows directly.",
    });
    return findings;
  }

  const at_ = (index: number, key?: string) => (key ? `${at}/${index}/${key}` : `${at}/${index}`);
  const start: Array<VersionPeriod & { from: number | null; to: number | null; implicitTo?: boolean; index: number }> = raw.map((version, index) => {
    const period = (version ?? {}) as VersionPeriod;
    const from = parseBoundary(period.validFrom);
    const to = parseBoundary(period.validTo);

    if (period.validFrom !== undefined && from === null) {
      const pos = locator?.locate(at_(index, "validFrom"));
      findings.push({
        severity: "error",
        code: "EFFECTIVE_VERSION_INVALID_DATE",
        message: `${label} version ${index + 1} has validFrom '${String(period.validFrom)}', which is not a date.`,
        path: at_(index, "validFrom"),
        line: pos?.line,
        column: pos?.column,
        hint: "Write it as YYYY-MM-DD.",
      });
    }
    if (period.validTo !== undefined && to === null) {
      const pos = locator?.locate(at_(index, "validTo"));
      findings.push({
        severity: "error",
        code: "EFFECTIVE_VERSION_INVALID_DATE",
        message: `${label} version ${index + 1} has validTo '${String(period.validTo)}', which is not a date.`,
        path: at_(index, "validTo"),
        line: pos?.line,
        column: pos?.column,
        hint: "Write it as YYYY-MM-DD, or omit it for an open period.",
      });
    }
    if (from !== null && to !== null && to < from) {
      const pos = locator?.locate(at_(index, "validTo"));
      findings.push({
        severity: "error",
        code: "EFFECTIVE_VERSION_INVALID_RANGE",
        message: `${label} version ${index + 1} ends before it starts.`,
        path: at_(index, "validTo"),
        line: pos?.line,
        column: pos?.column,
        hint: "validTo is the first date the version no longer applies.",
      });
    }

    return { index, from, to };
  });

  // A version without `validTo` ends the day before the next one starts: §5.12's own
  // example is a list of `validFrom` alone, and that is what a reader expects.
  const DAY = 86_400_000;
  start.forEach((version, index) => {
    const next = start[index + 1];
    if (version.to === null && next?.from !== null && next?.from !== undefined) {
      version.to = next.from - DAY;
      version.implicitTo = true;
    }
  });

  for (let i = 0; i < start.length - 1; i++) {
    const current = start[i]!;
    const next = start[i + 1]!;
    if (current.from === null || next.from === null) continue;

    if (next.from < current.from) {
      const pos = locator?.locate(at_(next.index, "validFrom"));
      findings.push({
        severity: "error",
        code: "EFFECTIVE_VERSIONS_UNSORTED",
        message: `${label} version ${next.index + 1} starts before version ${current.index + 1}; the list must read oldest first.`,
        path: at_(next.index, "validFrom"),
        line: pos?.line,
        column: pos?.column,
        hint: "Sort the versions by validFrom.",
      });
      continue;
    }

    if (next.from === current.from) {
      const pos = locator?.locate(at_(next.index, "validFrom"));
      findings.push({
        severity: "error",
        code: "EFFECTIVE_VERSIONS_DUPLICATE_START",
        message: `${label} versions ${current.index + 1} and ${next.index + 1} start on the same day.`,
        path: at_(next.index, "validFrom"),
        line: pos?.line,
        column: pos?.column,
        hint: "One version per day; the later one replaces the earlier.",
      });
      continue;
    }

    if (current.to === null) continue;

    if (current.to >= next.from) {
      const pos = locator?.locate(at_(current.index, "validTo"));
      findings.push({
        severity: "error",
        code: "EFFECTIVE_VERSIONS_OVERLAP",
        message: `${label} version ${current.index + 1} runs to ${day(current.to)}, which is also version ${next.index + 1}'s first day.`,
        path: at_(current.index, "validTo"),
        line: pos?.line,
        column: pos?.column,
        hint: `Close version ${current.index + 1} on ${day(next.from - DAY)}; a day belongs to one version.`,
      });
      continue;
    }

    if (current.to < next.from - DAY) {
      const pos = locator?.locate(at_(next.index, "validFrom"));
      findings.push({
        severity: "error",
        code: "EFFECTIVE_VERSIONS_GAP",
        message: `${label} has no version between ${day(current.to)} and ${day(next.from)}.`,
        path: at_(next.index, "validFrom"),
        line: pos?.line,
        column: pos?.column,
        hint: `Add a version covering ${day(current.to + DAY)} to ${day(next.from - DAY)}, or make the periods meet.`,
      });
    }
  }

  return findings;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Warns when a navigation entry is shown to a role that may not open its screen (ADR-0052).
 * A navigation role filter is presentation, not authorization, so such an entry is a link the
 * role sees and the host then refuses. A list view needs `read` granted without a condition,
 * because a list cannot apply a per-record read condition; a form view's create form needs
 * `create`, which may be conditional because it is decided when the form is submitted. A
 * dashboard needs neither: each KPI over an entity the role may not read is withheld on its
 * own. Entries without `roles` are shown to every role, as before, and are not checked.
 */
export function verifyNavigation(
  doc: KIRDocument | Record<string, unknown>,
  locator?: SourceLocator
): CompilerDiagnostic[] {
  const findings: CompilerDiagnostic[] = [];
  if (!Array.isArray(doc.navigation)) return findings;
  const views = isRecord(doc.views) ? doc.views : {};
  const entities = isRecord(doc.entities) ? doc.entities : {};

  doc.navigation.forEach((entry: unknown, index: number) => {
    if (!isRecord(entry) || typeof entry.view !== "string" || !Array.isArray(entry.roles)) return;
    const need = screenRequirement(views[entry.view]);
    if (!need) return;

    const entity = entities[need.entity];
    const { permissions, actions } = isRecord(entity) ? entity : {};
    for (const role of entry.roles) {
      if (typeof role !== "string" || roleGranted(permissions, need.operation, role, need.conditional, actions)) continue;
      const path = pointer("navigation", String(index), "roles");
      const position = locator?.locate(path);
      findings.push({
        severity: "warning",
        code: "NAVIGATION_ROLE_CANNOT_OPEN",
        message: `Navigation shows view '${entry.view}' to role '${role}', but '${need.operation}' on '${need.entity}' is not granted to '${role}', so the screen will be refused.`,
        path,
        line: position?.line,
        column: position?.column,
        hint: `Grant '${need.operation}' on '${need.entity}' to '${role}', or remove '${role}' from this entry.`,
      });
    }
  });

  return findings;
}

/** A period boundary as a date, because an epoch in a diagnostic helps nobody. */
function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** A period boundary, compared as a day. `null` when it is absent or unreadable. */
function parseBoundary(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return value;
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function verifyDocument(
  doc: KIRDocument | Record<string, unknown>,
  sourceText?: string
): VerificationResult {
  const locator = sourceText ? SourceLocator.fromText(sourceText) : undefined;
  const appRoles: string[] = Array.isArray(doc.roles) ? doc.roles : [];

  const findings: CompilerDiagnostic[] = [
    ...verifyWorkflows(doc.entities as Record<string, unknown>, appRoles, locator, doc.access),
    ...verifyDecisionTables(doc.decisions as Record<string, unknown>, locator),
    ...verifyPermissions(doc, locator),
    ...verifyIncludedRoles(doc, locator),
    ...verifyEvents(doc, locator),
    ...verifyPolicyTargets(doc, locator),
    ...verifyEffectiveDated(doc, locator),
    ...verifyNavigation(doc, locator),
  ];

  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warning");

  return {
    ok: errors.length === 0,
    findings,
    errors,
    warnings,
  };
}
