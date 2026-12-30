/**
 * How access to one entity differs between two versions of a model: operations, fields,
 * actions, transitions and the read filter.
 * License: Apache-2.0
 */

import { FIELD_PERMISSION_OPERATIONS, PERMISSION_OPERATIONS, writtenFilter } from "../access.js";
import { canonicalJson } from "../canonical-json.js";
import type { KIREntityDefinition } from "../types.js";
import { compareGates, Gate, gateOf, isRecord, own, shutsOut } from "./gates.js";
import type { ImpactFinding, ImpactLevel } from "./types.js";

/** The operations that an action of the same name also gates (ADR-0064). */
const ACTION_GATED: readonly string[] = ["create", "update", "delete"];

export const finding = (level: ImpactLevel, path: string, message: string): ImpactFinding => ({ level, path, message });

export const same = (before: unknown, after: unknown): boolean => canonicalJson(before) === canonicalJson(after);

const namesOf = (one: unknown, other: unknown): string[] => [
  ...new Set([...Object.keys(isRecord(one) ? one : {}), ...Object.keys(isRecord(other) ? other : {})]),
];

function gateFindings(before: Gate, after: Gate, path: string): ImpactFinding[] {
  const change = compareGates(before, after);
  if (change === "same") return [];
  const message = {
    widening: "More callers, or more records, are let in.",
    restricting: "Fewer callers, or fewer records, are let in.",
    unclassified: "This grant cannot be compared.",
  }[change];
  return [finding(change, path, message)];
}

/** What `permissions` say of an operation, where a condition for `read` stands in `readConditions`. */
function permissionGate(entity: KIREntityDefinition, operation: string): Gate {
  const gate = gateOf(own(entity.permissions, operation));
  const conditions = operation === "read" ? Object.entries(entity.readConditions ?? {}) : [];
  return typeof gate === "string" || conditions.length === 0 ? gate : new Map([...gate, ...conditions]);
}

const actionGate = (entity: KIREntityDefinition, operation: string): Gate =>
  gateOf(ACTION_GATED.includes(operation) ? own(own(entity.actions, operation), "roles") : undefined);

/** Stating `everyone` opens screens and tools that leave an unsaid operation closed. */
function everyoneFindings(before: unknown, after: unknown, path: string): ImpactFinding[] {
  if (same(before, after)) return [];
  const was = Array.isArray(before) ? before : before === true ? [true] : [];
  const is = Array.isArray(after) ? after : after === true ? [true] : [];
  const added = is.some((item) => !was.includes(item));
  return [finding(added ? "widening" : "restricting", path, "What is stated to be for everyone changed.")];
}

function operationFindings(before: KIREntityDefinition, after: KIREntityDefinition, at: string): ImpactFinding[] {
  return [
    ...PERMISSION_OPERATIONS.flatMap((operation) => [
      ...gateFindings(permissionGate(before, operation), permissionGate(after, operation), `${at}.permissions.${operation}`),
      ...gateFindings(actionGate(before, operation), actionGate(after, operation), `${at}.actions.${operation}.roles`),
    ]),
    ...everyoneFindings(before.everyone, after.everyone, `${at}.everyone`),
  ];
}

function fieldFindings(before: KIREntityDefinition, after: KIREntityDefinition, at: string): ImpactFinding[] {
  return Object.keys(after.fields)
    .filter((name) => Object.hasOwn(before.fields, name))
    .flatMap((name) => {
      const [was, is] = [before.fields[name]!, after.fields[name]!];
      const path = `${at}.fields.${name}`;
      return [
        ...FIELD_PERMISSION_OPERATIONS.flatMap((operation) =>
          gateFindings(
            gateOf(own(was.permissions, operation)),
            gateOf(own(is.permissions, operation)),
            `${path}.permissions.${operation}`
          )
        ),
        ...everyoneFindings(was.everyone, is.everyone, `${path}.everyone`),
      ];
    });
}

/** The roles of the actions and transitions that both versions have. */
function namedFindings(before: unknown, after: unknown, at: string): ImpactFinding[] {
  return namesOf(before, after).flatMap((name) => {
    const [was, is] = [own(before, name), own(after, name)];
    if (!isRecord(was) || !isRecord(is)) return [];
    return [
      ...gateFindings(gateOf(was.roles), gateOf(is.roles), `${at}.${name}.roles`),
      ...everyoneFindings(was.everyone, is.everyone, `${at}.${name}.everyone`),
    ];
  });
}

/** The parts that a filter joins with "and". */
function conjuncts(filter: unknown): string[] {
  if (filter === undefined) return [];
  if (Array.isArray(filter) && filter[0] === "and") return filter.slice(1).flatMap(conjuncts);
  return [canonicalJson(filter)!];
}

function filterFindings(before: KIREntityDefinition, after: KIREntityDefinition, at: string): ImpactFinding[] {
  if (same(before.readFilter, after.readFilter)) return [];
  const path = `${at}.readFilter`;
  const was = conjuncts(writtenFilter(before));
  const is = conjuncts(writtenFilter(after));
  const kept = was.every((part) => is.includes(part));
  const added = is.some((part) => !was.includes(part));
  if (kept && added) return [finding("restricting", path, "The read filter shows fewer records.")];
  if (!kept && !added) return [finding("widening", path, "A part of the read filter was removed.")];
  if (!kept) return [finding("unclassified", path, "The read filter changed.")];
  // The same filter as written: what differs comes from the permissions, which are compared.
  const explained =
    !same(before.permissions, after.permissions) || !same(before.readConditions, after.readConditions);
  return explained ? [] : [finding("unclassified", path, "The read filter differs for no declared reason.")];
}

export function entityAccessFindings(name: string, before: KIREntityDefinition, after: KIREntityDefinition): ImpactFinding[] {
  const at = `entities.${name}`;
  return [
    ...operationFindings(before, after, at),
    ...fieldFindings(before, after, at),
    ...namedFindings(before.actions, after.actions, `${at}.actions`),
    ...namedFindings(before.workflow?.transitions, after.workflow?.transitions, `${at}.workflow.transitions`),
    ...filterFindings(before, after, at),
  ];
}

/** Whether anyone may do anything with a new entity. */
export function isOpenEntity(entity: KIREntityDefinition): boolean {
  const operations = PERMISSION_OPERATIONS.some(
    (operation) => !shutsOut(permissionGate(entity, operation)) && !shutsOut(actionGate(entity, operation))
  );
  const named = [...Object.values(entity.actions ?? {}), ...Object.values(entity.workflow?.transitions ?? {})];
  // Nobody reaches the record of an embedded entity by itself.
  return (!entity.embedded && operations) || named.some((one) => !shutsOut(gateOf(one.roles)));
}

/** Whether every caller may read a field of an entity. */
export function isReadByAnyone(entity: KIREntityDefinition, field: unknown): boolean {
  return permissionGate(entity, "read") === "any" && gateOf(own(own(field, "permissions"), "read")) === "any";
}
