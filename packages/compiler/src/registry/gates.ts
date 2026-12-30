/**
 * Who passes one declaration of roles, and whether a new one lets in more.
 *
 * The engine joins the gates of an operation with "and", and the roles of an actor with "or".
 * Both only ever add, so access grows nowhere when no single gate grows.
 * License: Apache-2.0
 */

import { conditionMeaning } from "../access-matrix.js";

/** `true`, or the condition on the record. */
type Grant = true | string;

/** `any` is every caller, with or without a role. `unknown` is a shape that cannot be read. */
export type Gate = "any" | "unknown" | ReadonlyMap<string, Grant>;

export type GateChange = "same" | "restricting" | "widening" | "unclassified";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A value of an own key only, so that a name such as `constructor` is no other thing. */
export const own = (record: unknown, key: string): unknown =>
  isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;

const isRole = (value: unknown): boolean => typeof value === "string";
const isGrant = (value: unknown): boolean => typeof value === "boolean" || typeof value === "string";

export function gateOf(declared: unknown): Gate {
  if (declared === undefined) return "any";
  if (Array.isArray(declared)) {
    return declared.every(isRole) ? new Map(declared.map((role: string) => [role, true])) : "unknown";
  }
  if (!isRecord(declared) || !Object.values(declared).every(isGrant)) return "unknown";
  // `false` denies, so it grants nothing.
  return new Map(Object.entries(declared).filter((entry): entry is [string, Grant] => entry[1] !== false));
}

export const shutsOut = (gate: Gate): boolean => typeof gate !== "string" && gate.size === 0;

/** Whether what `before` granted holds everything that `after` grants. */
const covers = (before: Grant | undefined, after: Grant): boolean => {
  if (before === true) return true;
  if (before === undefined || after === true) return false;
  return conditionMeaning(before) === conditionMeaning(after);
};

export function compareGates(before: Gate, after: Gate): GateChange {
  if (before === "unknown" || after === "unknown") return "unclassified";
  if (before === "any") return after === "any" ? "same" : "restricting";
  if (after === "any") return "widening";
  if ([...after].some(([role, grant]) => !covers(before.get(role), grant))) return "widening";
  const narrowed = [...before].some(([role, grant]) => !after.has(role) || !covers(after.get(role), grant));
  return narrowed ? "restricting" : "same";
}
