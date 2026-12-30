/**
 * Visits every difference between two KIR documents. A difference that no rule names is
 * `unclassified`, so that what this analysis does not know is never taken to be safe.
 * License: Apache-2.0
 */

import type { KIRDocument } from "../types.js";
import { finding, same } from "./entity-access.js";
import { isRecord, own } from "./gates.js";
import type { ImpactFinding } from "./types.js";

/** A rule that leaves the parts of a value to the rules below it. */
export const DESCEND = "descend";

export interface Change {
  before: unknown;
  after: unknown;
  path: readonly string[];
  /** `path`, as a finding names it. */
  at: string;
  candidate: KIRDocument;
}

export type Rule = (change: Change) => ImpactFinding[] | typeof DESCEND;

/** Maps from a name to a declaration: a missing one is an empty one. */
const NAMED_MAPS: readonly string[] = [
  "entities",
  "events",
  "policies",
  "entities.*.actions",
  "entities.*.workflow.transitions",
];

const matches = (pattern: string, path: readonly string[]): boolean => {
  const parts = pattern.split(".");
  return parts.length === path.length && parts.every((part, i) => part === "*" || part === path[i]);
};

export class KirWalker {
  constructor(
    private readonly rules: readonly (readonly [string, Rule])[],
    private readonly candidate: KIRDocument
  ) {}

  walk(before: unknown, after: unknown, path: readonly string[] = []): ImpactFinding[] {
    if (same(before, after)) return [];
    const at = path.join(".");
    const rule = this.rules.find(([pattern]) => matches(pattern, path))?.[1];
    const answered = rule ? rule({ before, after, path, at, candidate: this.candidate }) : DESCEND;
    if (answered !== DESCEND) return answered;

    const isMap = NAMED_MAPS.some((pattern) => matches(pattern, path));
    const [was, is] = isMap ? [before ?? {}, after ?? {}] : [before, after];
    if (!isRecord(was) || !isRecord(is)) return [finding("unclassified", at, "The effect of this change is not known.")];
    const keys = [...new Set([...Object.keys(was), ...Object.keys(is)])];
    return keys.flatMap((key) => this.walk(own(was, key), own(is, key), [...path, key]));
  }
}
