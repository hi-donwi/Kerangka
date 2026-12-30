/**
 * The impact of changes to what a record holds: entities, fields, rules and invariants.
 * License: Apache-2.0
 */

import { canonicalJson } from "../canonical-json.js";
import { toSnakeCase } from "../ddl/generator.js";
import { PRIMITIVE_TYPES } from "../shorthand.js";
import type { KIRDocument } from "../types.js";
import { finding, isOpenEntity, isReadByAnyone, same } from "./entity-access.js";
import { isRecord } from "./gates.js";
import type { Change, Rule } from "./walk.js";
import { DESCEND } from "./walk.js";
import type { ImpactFinding } from "./types.js";

/** The name a database knows a table or a column by. Two names that share it share the data. */
const stored = (name: string): string => toSnakeCase(name).toLowerCase();

/** Names that an engine or an expression already gives a meaning to, such as scoping or ownership. */
const RESERVED_FIELDS: readonly string[] = [
  ...["tenantId", "deleted", "deletedAt", "createdAt", "updatedAt", "createdBy", "updatedBy"],
  ...["actor", "ctx", "input", "record", "uses"],
].map(stored);

const entityOf = (kir: KIRDocument, name: string) => kir.entities[name]!;

const sharesName = (name: string, names: readonly string[]): boolean =>
  names.some((other) => other !== name && stored(other) === stored(name));

const entityRule: Rule = ({ before, after, path, at, candidate }) => {
  if (before !== undefined && after !== undefined) return DESCEND;
  if (after === undefined) return [finding("breaking", at, "The entity and its stored records are no longer served.")];
  if (sharesName(path[1]!, Object.keys(candidate.entities))) {
    return [finding("unclassified", at, "Another entity is stored under the same table name.")];
  }
  const open = isOpenEntity(after as KIRDocument["entities"][string]);
  return open
    ? [finding("widening", at, `New permissions: callers may work with '${path[1]}'.`)]
    : [finding("safe", at, "A new entity that nobody may reach.")];
};

/** A field that changes nothing of the records that exist, and publishes nothing to every caller. */
function addedField({ after, path, at, candidate }: Change): ImpactFinding {
  const field = after as Record<string, unknown>;
  const entity = entityOf(candidate, path[1]!);
  const plain = [...PRIMITIVE_TYPES, "enum"].includes(field.type as string);
  if (field.required && field.default === undefined) {
    return finding("breaking", at, "Stored records have no value for this required field.");
  }
  const name = path[3]!;
  const claimed = RESERVED_FIELDS.includes(stored(name)) || sharesName(name, Object.keys(entity.fields));
  if (!plain || field.compute !== undefined || field.unique || entity.embedded || claimed) {
    return finding("unclassified", at, "The effect of this new field cannot be determined.");
  }
  return isReadByAnyone(entity, field)
    ? finding("widening", at, "The new field is readable by every caller.")
    : finding("safe", at, "A new optional field.");
}

const fieldRule: Rule = (change) => {
  if (change.before !== undefined && change.after !== undefined) return DESCEND;
  if (change.after === undefined) return [finding("breaking", change.at, "The field and its stored values are removed.")];
  return [addedField(change)];
};

const requiredRule: Rule = ({ after, at }) =>
  after
    ? [finding("breaking", at, "Stored records may have no value for this field.")]
    : [finding("widening", at, "A constraint was removed: the field is no longer required.")];

const valuesRule: Rule = ({ before, after, at }) => {
  const is = Array.isArray(after) ? after : [];
  const lost = Array.isArray(before) && before.some((value) => !is.includes(value));
  return lost ? [finding("breaking", at, "An enum value that stored records may hold is removed.")] : DESCEND;
};

const uniqueRule: Rule = ({ after, at }) =>
  after ? [finding("breaking", at, "Stored records may hold the same value twice.")] : DESCEND;

/** `system` and `immutable` keep callers from writing a field. */
const writeGuardRule: Rule = ({ after, at }) =>
  after
    ? [finding("restricting", at, "Callers may no longer change the field.")]
    : [finding("widening", at, "A guard against writing the field was removed.")];

/** A rule or an invariant without its message, which only a reader sees. */
const meaning = (item: unknown): string => canonicalJson({ ...(item as object), message: undefined })!;

const listOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** Rules and invariants: one that is gone widens what may be stored; a new one may refuse stored records. */
const constraintRule: Rule = ({ before, after, at }) => {
  const [was, is] = [listOf(before), listOf(after)];
  const removed = was.filter((item) => !is.some((other) => meaning(other) === meaning(item)));
  const added = is.filter((item) => !was.some((other) => meaning(other) === meaning(item)));
  const gone = removed.map((item) =>
    added.some((other) => same(other.id, item.id))
      ? finding("unclassified", `${at}.${String(item.id)}`, "The constraint changed.")
      : finding("widening", `${at}.${String(item.id)}`, "The constraint was removed.")
  );
  const fresh = added
    .filter((item) => !removed.some((other) => same(other.id, item.id)))
    .map((item) => finding("breaking", `${at}.${String(item.id)}`, "Stored records may not meet this new constraint."));
  const found = [...gone, ...fresh];
  return found.length > 0 ? found : [finding("safe", at, "Only messages or the order changed.")];
};

export const DATA_RULES: readonly (readonly [string, Rule])[] = [
  ["entities.*", entityRule],
  ["entities.*.rules", constraintRule],
  ["entities.*.invariants", constraintRule],
  ["entities.*.indexes", ({ at }) => [finding("safe", at, "Indexes changed.")]],
  ["entities.*.fields.*", fieldRule],
  ["entities.*.fields.*.description", ({ at }) => [finding("safe", at, "Description changed.")]],
  ["entities.*.fields.*.required", requiredRule],
  ["entities.*.fields.*.type", ({ at }) => [finding("breaking", at, "Stored values are of another type.")]],
  ["entities.*.fields.*.values", valuesRule],
  ["entities.*.fields.*.unique", uniqueRule],
  ["entities.*.fields.*.system", writeGuardRule],
  ["entities.*.fields.*.immutable", writeGuardRule],
];
