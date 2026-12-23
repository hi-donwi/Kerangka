/**
 * What a store may ask its database for, out of the predicate the engine will evaluate.
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 *
 * A store narrows a scan with the parts of `QueryOptions.where` it can prove the engine agrees
 * with (ADR-0039). That proof is the same for every SQL store, so it is made here once and a
 * store only writes the result down in its dialect. See ADR-0058.
 */

/** The part of an entity definition the plan needs. A KIR entity is one. */
export interface PredicateEntity {
  readonly fields: Readonly<Record<string, { readonly type: string; readonly required?: boolean }>>;
}

export type PredicateValue = string | number | boolean;
export type PredicateOperator = "=" | "<>" | "<" | "<=" | ">" | ">=";

export type StorePredicate =
  | { readonly kind: "constant"; readonly value: boolean }
  | { readonly kind: "all" | "any"; readonly parts: readonly StorePredicate[] }
  | {
      readonly kind: "compare";
      readonly field: string;
      readonly operator: PredicateOperator;
      readonly value: PredicateValue;
      /** Whether the engine keeps a record that has no value there, which SQL never does by itself. */
      readonly keepsNull: boolean;
    }
  | {
      readonly kind: "member";
      readonly field: string;
      readonly values: readonly PredicateValue[];
      readonly negated: boolean;
      readonly keepsNull: boolean;
    }
  | { readonly kind: "null"; readonly field: string; readonly negated: boolean };

export interface PredicatePlan {
  /** Holds for every record the engine keeps, and possibly for more. */
  readonly predicate: StorePredicate;
  /** Whether it holds for exactly the records the engine keeps. */
  readonly exact: boolean;
}

/** A membership list longer than this is left to the engine: a driver limits its parameters. */
const MAX_MEMBERS = 1000;

const NUMBER_TYPES = new Set(["int", "integer", "decimal", "float", "number", "double"]);
const WHOLE_TYPES = new Set(["int", "integer"]);
const BOOLEAN_TYPES = new Set(["bool", "boolean"]);
/** Kept as text by every SQL store, and compared by the engine as the same text. */
const TEXT_TYPES = new Set(["string", "text", "email", "enum", "ref"]);

const OPERATORS: Readonly<Record<string, PredicateOperator>> = {
  "==": "=", "!=": "<>", "<>": "<>", "<": "<", "<=": "<=", ">": ">", ">=": ">=",
};
const OPPOSITE: Readonly<Record<PredicateOperator, PredicateOperator>> = {
  "=": "<>", "<>": "=", "<": ">=", "<=": ">", ">": "<=", ">=": "<",
};
/** The operator that says the same with its two sides exchanged. */
const MIRRORED: Readonly<Record<PredicateOperator, PredicateOperator>> = {
  "=": "=", "<>": "<>", "<": ">", "<=": ">=", ">": "<", ">=": "<=",
};
const NODES = new Set([
  "get", "actor", "literal", "now", "and", "or", "not", "is_null", "count", "len", "in", ...Object.keys(OPERATORS),
]);

const EVERYTHING: PredicatePlan = { predicate: { kind: "constant", value: true }, exact: true };

/**
 * Plans the predicate of a list for a SQL store.
 *
 * @param available Which declared fields the store can compare, for a table that does not hold
 *   every one as its declared type. All of them when left out.
 */
export function planPredicate(
  entity: PredicateEntity | undefined,
  where: unknown,
  available: (field: string) => boolean = () => true
): PredicatePlan {
  if (where === undefined || where === null) return EVERYTHING;
  const typeOf = (field: string): string | undefined =>
    entity && Object.hasOwn(entity.fields, field) && available(field) ? entity.fields[field]!.type : undefined;
  return plan(where, false, typeOf) ?? { ...EVERYTHING, exact: false };
}

type TypeOf = (field: string) => string | undefined;

/**
 * `negated` asks for the records the node does not keep. A negation is carried down to the
 * comparisons, because `NOT` around a clause that keeps too much would keep too little.
 * Undefined is a node whose answer the store cannot know.
 */
function plan(node: unknown, negated: boolean, typeOf: TypeOf): PredicatePlan | undefined {
  if (!Array.isArray(node)) {
    return { predicate: { kind: "constant", value: Boolean(node) !== negated }, exact: true };
  }
  const [operator, left, right] = node as [unknown, unknown, unknown];
  switch (operator) {
    case "and":
    case "or":
      return combine(node.slice(1), (operator === "and") !== negated, negated, typeOf);
    case "not":
      return plan(left, !negated, typeOf);
    case "get": {
      const field = fieldOf(node);
      return field !== undefined && BOOLEAN_TYPES.has(typeOf(field) ?? "")
        ? compare(field, "=", true, false, negated)
        : undefined;
    }
    case "is_null": {
      const field = fieldOf(left);
      return field !== undefined && typeOf(field) !== undefined
        ? { predicate: { kind: "null", field, negated }, exact: true }
        : undefined;
    }
    case "in":
      return member(left, right, negated, typeOf);
    default: {
      const comparison = typeof operator === "string" && Object.hasOwn(OPERATORS, operator) ? OPERATORS[operator] : undefined;
      if (!comparison) return undefined;
      const field = fieldOf(left);
      return field === undefined
        ? comparisonOf(fieldOf(right), MIRRORED[comparison], left, negated, typeOf)
        : comparisonOf(field, comparison, right, negated, typeOf);
    }
  }
}

/** Every part must hold for `all`, so one that is not known can be left out. For `any` none can. */
function combine(nodes: readonly unknown[], all: boolean, negated: boolean, typeOf: TypeOf): PredicatePlan | undefined {
  const plans = nodes.map((node) => plan(node, negated, typeOf));
  const known = plans.filter((part): part is PredicatePlan => part !== undefined);
  if (known.length < plans.length && (!all || known.length === 0)) return undefined;
  return {
    predicate:
      known.length === 0
        ? { kind: "constant", value: all }
        : known.length === 1
          ? known[0]!.predicate
          : { kind: all ? "all" : "any", parts: known.map((part) => part.predicate) },
    exact: known.length === plans.length && known.every((part) => part.exact),
  };
}

function comparisonOf(
  field: string | undefined,
  operator: PredicateOperator,
  operand: unknown,
  negated: boolean,
  typeOf: TypeOf
): PredicatePlan | undefined {
  if (field === undefined) return undefined;
  const type = typeOf(field);
  const value = literalOf(operand);
  if (type === undefined || !comparable(type, value)) return undefined;
  // Text is ordered by a collation in the database and by code unit in the engine.
  if (TEXT_TYPES.has(type) && operator !== "=" && operator !== "<>") return undefined;
  // The engine takes a missing value for false. It is different from every other value, and neither
  // before nor after one.
  const keepsNull = operator === "=" ? value === false : operator === "<>";
  return compare(field, operator, value, keepsNull, negated);
}

function compare(
  field: string,
  operator: PredicateOperator,
  value: PredicateValue,
  keepsNull: boolean,
  negated: boolean
): PredicatePlan {
  return {
    predicate: negated
      ? { kind: "compare", field, operator: OPPOSITE[operator], value, keepsNull: !keepsNull }
      : { kind: "compare", field, operator, value, keepsNull },
    exact: true,
  };
}

function member(left: unknown, right: unknown, negated: boolean, typeOf: TypeOf): PredicatePlan | undefined {
  const field = fieldOf(left);
  const type = field === undefined ? undefined : typeOf(field);
  const values = listOf(right);
  if (field === undefined || type === undefined || !values || values.length > MAX_MEMBERS) return undefined;
  if (values.length === 0) return { predicate: { kind: "constant", value: negated }, exact: true };
  if (!values.every((value): value is PredicateValue => comparable(type, value))) return undefined;
  return { predicate: { kind: "member", field, values, negated, keepsNull: negated }, exact: true };
}

/** The field of `["get", field]`. A path into a value has no column of its own. */
function fieldOf(node: unknown): string | undefined {
  return Array.isArray(node) && node.length === 2 && node[0] === "get" && typeof node[1] === "string" ? node[1] : undefined;
}

function literalOf(node: unknown): unknown {
  if (!Array.isArray(node)) return node;
  return node.length === 2 && node[0] === "literal" ? node[1] : undefined;
}

function listOf(node: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(node)) return undefined;
  if (node.length === 2 && node[0] === "literal") return Array.isArray(node[1]) ? node[1] : undefined;
  return typeof node[0] === "string" && NODES.has(node[0]) ? undefined : node;
}

/** Whether the database and the engine read the value as the same one, in a column of the type. */
function comparable(type: string, value: unknown): value is PredicateValue {
  if (NUMBER_TYPES.has(type)) {
    return typeof value === "number" && Number.isFinite(value) && (!WHOLE_TYPES.has(type) || Number.isSafeInteger(value));
  }
  if (BOOLEAN_TYPES.has(type)) return typeof value === "boolean";
  // No database text holds a NUL, and PostgreSQL refuses the statement that asks for one.
  return TEXT_TYPES.has(type) && typeof value === "string" && !value.includes("\0");
}

/** How a store writes the parts of a plan. */
export interface PredicateDialect {
  column(field: string, operator: PredicateOperator | "in" | "not in" | "null"): string;
  /** Adds a parameter and returns its placeholder. */
  parameter(value: PredicateValue, field: string): string;
  /** Whether the column of the field can hold no NULL, so that nothing has to be said about it. */
  neverNull(field: string): boolean;
}

/**
 * The SQL of a planned predicate, or undefined when it keeps everything. No clause relies on how
 * SQL treats NULL: a comparison the engine answers with yes for a missing value says so.
 */
export function predicateSql(predicate: StorePredicate, dialect: PredicateDialect): string | undefined {
  return predicate.kind === "constant" && predicate.value ? undefined : clause(predicate, dialect, true);
}

function clause(predicate: StorePredicate, dialect: PredicateDialect, outermost = false): string {
  switch (predicate.kind) {
    case "constant":
      return predicate.value ? "TRUE" : "FALSE";
    case "all": {
      const sql = predicate.parts.map((part) => clause(part, dialect)).join(" AND ");
      return outermost ? sql : `(${sql})`;
    }
    case "any":
      return `(${predicate.parts.map((part) => clause(part, dialect)).join(" OR ")})`;
    case "null":
      return `${dialect.column(predicate.field, "null")} IS ${predicate.negated ? "NOT " : ""}NULL`;
    case "compare": {
      const { field, operator, value } = predicate;
      return orNull(`${dialect.column(field, operator)} ${operator} ${dialect.parameter(value, field)}`, predicate, dialect);
    }
    case "member": {
      const placeholders = predicate.values.map((value) => dialect.parameter(value, predicate.field)).join(", ");
      const column = dialect.column(predicate.field, predicate.negated ? "not in" : "in");
      return orNull(`${column} ${predicate.negated ? "NOT IN" : "IN"} (${placeholders})`, predicate, dialect);
    }
  }
}

function orNull(sql: string, atom: { field: string; keepsNull: boolean }, dialect: PredicateDialect): string {
  if (!atom.keepsNull || dialect.neverNull(atom.field)) return sql;
  return `(${sql} OR ${dialect.column(atom.field, "null")} IS NULL)`;
}
