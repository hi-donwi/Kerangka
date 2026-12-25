/**
 * The order of the computed fields of an entity: each after those that it reads
 * (spec/semantics/computed.md, section 3).
 */

import { K1_ROW_AGGREGATES } from "@kerangka/k1";
import type { FieldDefinition } from "./types.js";

/** The fields of the record that an expression reads. */
export const fieldsRead = (expression: unknown): Set<string> => reads(expression, false, new Set());

/** Adds the fields of the record that an expression reads. A bare name in a row is one of the row. */
function reads(node: unknown, inRow: boolean, found: Set<string>): Set<string> {
  if (!node || typeof node !== "object") return found;
  const { $bind, $expr, args } = node as { $bind?: unknown; $expr?: unknown; args?: unknown };
  if (typeof $bind === "string") {
    const [root = "", member] = $bind.split(/[.[\]'"]+/);
    if (root === "record") {
      if (member) found.add(member);
    } else if (!inRow) {
      found.add(root);
    }
    return found;
  }
  const overRows = K1_ROW_AGGREGATES.includes(String($expr));
  if (Array.isArray(args)) args.forEach((arg, i) => reads(arg, inRow || (overRows && i === 1), found));
  return found;
}

/**
 * The computed fields in the order to compute them, or a circle of them, such as `a, b, a`. Neither
 * where no computed field reads another one: any order does.
 */
export function computeOrder(fields: Record<string, FieldDefinition>): { order?: string[]; cycle?: string[] } {
  const computed = Object.keys(fields).filter((name) => fields[name]!.compute !== undefined);
  const needs = new Map(
    computed.map((name) => {
      const read = fieldsRead(fields[name]!.compute);
      return [name, computed.filter((other) => read.has(other))];
    })
  );
  if (computed.every((name) => needs.get(name)!.length === 0)) return {};

  const order = new Set<string>();
  const place = (name: string, readers: string[]): string[] | undefined => {
    if (order.has(name)) return undefined;
    if (readers.includes(name)) return [...readers.slice(readers.indexOf(name)), name];
    for (const needed of needs.get(name)!) {
      const cycle = place(needed, [...readers, name]);
      if (cycle) return cycle;
    }
    order.add(name);
    return undefined;
  };
  for (const name of computed) {
    const cycle = place(name, []);
    if (cycle) return { cycle };
  }
  return { order: [...order] };
}
