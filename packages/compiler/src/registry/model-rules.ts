/**
 * The impact of changes to behaviour and to the model as a whole, and the paths that the access
 * analysis of an entity answers.
 * License: Apache-2.0
 */

import { FIELD_PERMISSION_OPERATIONS, PERMISSION_OPERATIONS } from "../access.js";
import { finding, same } from "./entity-access.js";
import { gateOf, isRecord, own, shutsOut } from "./gates.js";
import { DESCEND, Rule } from "./walk.js";
import type { ImpactLevel } from "./types.js";

const fixed =
  (level: ImpactLevel, message: string): Rule =>
  ({ at }) => [finding(level, at, message)];

/** Answered by `entityAccessFindings`, which compares who passes and not how it is written. */
const answeredByAccess: Rule = () => [];

/** Only the operations that the access analysis reads are answered by it. */
const permissionsRule =
  (operations: readonly string[]): Rule =>
  ({ before, after, at }) => {
    const sides = [before, after].filter((side) => side !== undefined);
    const readable = sides.every((side) => isRecord(side) && Object.keys(side).every((key) => operations.includes(key)));
    return readable ? [] : [finding("unclassified", at, "These permissions cannot be compared.")];
  };

const addedOrRemoved =
  (added: ImpactLevel, removed: ImpactLevel, what: string): Rule =>
  ({ before, after, at }) => {
    if (before === undefined) return [finding(added, at, `${what} added.`)];
    if (after === undefined) return [finding(removed, at, `${what} removed.`)];
    return DESCEND;
  };

const actionRule: Rule = ({ before, after, at }) => {
  if (before !== undefined && after !== undefined) return DESCEND;
  if (after === undefined) return [finding("breaking", at, "Callers have no such action.")];
  return shutsOut(gateOf(own(after, "roles")))
    ? [finding("safe", at, "A new action that no role may run.")]
    : [finding("widening", at, "New permissions: a new action may be run.")];
};

const transitionRule: Rule = ({ before, after, at }) => {
  if (before !== undefined && after !== undefined) return DESCEND;
  if (after === undefined) return [finding("breaking", at, "The transition was removed.")];
  return shutsOut(gateOf(own(after, "roles")))
    ? [finding("unclassified", at, "A new transition; a timer may still take it.")]
    : [finding("widening", at, "New permissions: a new transition may be taken.")];
};

/** A guard narrows who may run something, so losing one widens it. */
const guardRule: Rule = ({ before, after, at }) => {
  if (after === undefined) return [finding("widening", at, "A guard was removed.")];
  if (before === undefined) return [finding("restricting", at, "A guard was added.")];
  return [finding("unclassified", at, "A guard changed.")];
};

const rolesRule: Rule = ({ before, after, at }) => {
  const was = Array.isArray(before) ? before : [];
  const is = Array.isArray(after) ? after : [];
  if (is.some((role) => !was.includes(role))) return [finding("widening", at, "New roles.")];
  return same([...was].sort(), [...is].sort())
    ? [finding("safe", at, "The order of the roles changed.")]
    : [finding("restricting", at, "Roles were removed.")];
};

const closedRule: Rule = ({ after, at }) =>
  after === "closed"
    ? [finding("restricting", at, "The model is now closed.")]
    : [finding("widening", at, "The model is no longer closed.")];

const tenancyRule: Rule = ({ before, after, at }) => {
  if (before === undefined) return [finding("breaking", at, "Stored records have no tenant.")];
  if (after === undefined) return [finding("widening", at, "Records are no longer kept apart by tenant.")];
  return [finding("unclassified", at, "Multitenancy changed.")];
};

export const MODEL_RULES: readonly (readonly [string, Rule])[] = [
  ["meta.title", fixed("safe", "Title changed.")],
  ["meta.description", fixed("safe", "Description changed.")],
  ["meta.version", fixed("safe", "Model version changed.")],
  ["examples", fixed("safe", "Examples changed.")],
  ["roles", rolesRule],
  ["roleDefinitions.*.description", fixed("safe", "Description changed.")],
  ["access", closedRule],
  ["multitenancy", tenancyRule],
  ["events.*", addedOrRemoved("safe", "breaking", "Event")],
  ["policies.*", addedOrRemoved("widening", "breaking", "Policy")],
  ["entities.*.permissions", permissionsRule(PERMISSION_OPERATIONS)],
  ["entities.*.readConditions", answeredByAccess],
  ["entities.*.readFilter", answeredByAccess],
  ["entities.*.everyone", answeredByAccess],
  ["entities.*.fields.*.permissions", permissionsRule(FIELD_PERMISSION_OPERATIONS)],
  ["entities.*.fields.*.everyone", answeredByAccess],
  ["entities.*.actions.*", actionRule],
  ["entities.*.actions.*.roles", answeredByAccess],
  ["entities.*.actions.*.everyone", answeredByAccess],
  ["entities.*.actions.*.when", guardRule],
  ["entities.*.workflow.transitions.*", transitionRule],
  ["entities.*.workflow.transitions.*.roles", answeredByAccess],
  ["entities.*.workflow.transitions.*.everyone", answeredByAccess],
  ["entities.*.workflow.transitions.*.when", guardRule],
];
