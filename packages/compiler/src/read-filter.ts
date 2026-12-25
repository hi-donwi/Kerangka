import { compileExpression } from "@kerangka/k1";
import type { ExprNode as K1Node } from "@kerangka/k1";

/**
 * Lowers a K1 expression into the engine's tuple AST.
 *
 * There are two ASTs in this codebase and this is the only place they meet. `@kerangka/k1` parses
 * the author's infix source into `{$expr, args}` / `{$bind}` / `{literal}`; the engine, the REST
 * query evaluator, and `ports.QueryPredicate` all speak tuples `["op", left, right]`. Until now
 * nothing bridged them, so a `readFilter` stayed a string from the compiler all the way to the
 * engine, where `engine.ts:1456` only accepted an object and so dropped it. A model that declared
 * a read filter ran with none, and reported nothing.
 *
 * The interesting part is `$bind`. A bind is a dotted path, and which thing it names depends on
 * its first segment:
 *
 * - `actor.tenantId` is a path into the **caller**, and becomes `["actor", "tenantId"]`.
 * - anything else is a field of the **record**, and becomes `["get", "field"]`.
 *
 * Those two are not interchangeable, and conflating them is the failure this function exists to
 * prevent: lowered as a record read, `["get", "actor.tenantId"]` is `undefined` on every row, so
 * the predicate matches nothing. A filter that matches nothing leaks nothing, which is how a
 * serious bug survives a security review looking correct.
 *
 * A path into anything other than the record or the actor — `user.x`, `state.y`, `data.z` — is
 * rejected rather than guessed at. `user` and `state` are read off the record where the caller of
 * this function says that the entity has a field of that name. See ADR-0040 and ADR-0072.
 */

/** The tuple form the engine evaluates. Kept structural; `ports` may not depend on the engine. */
export type TupleExpr = unknown;

export class ReadFilterLoweringError extends Error {
  readonly code = "READ_FILTER_LOWERING_FAILED";

  constructor(
    /** What is wrong with the condition, as what it does: "uses 'len', which …". */
    readonly problem: string,
    /** The author's source, so the diagnostic points at something they wrote. */
    readonly source: string
  ) {
    super(`${problem} in readFilter: ${source}`);
    this.name = "ReadFilterLoweringError";
  }
}

/** Bind roots that name the caller. Everything else must be an explicit record field. */
const ACTOR_ROOT = "actor";
const ACTOR_ROLES = [ACTOR_ROOT, "roles"];

/** Bind roots that mean something else entirely, and so cannot be lowered to a record read. */
const FOREIGN_ROOTS: ReadonlySet<string> = new Set(["user", "state", "data", "functions", "now", "record"]);

/** Those that a condition of a model never has, so that a field of this name is meant. */
const FIELD_NAMES: ReadonlySet<string> = new Set(["user", "state"]);

/** Conditions on two values. Everything else a list can evaluate is made of these. */
const COMPARISONS: ReadonlySet<string> = new Set(["==", "!=", "<>", "<", "<=", ">", ">=", "in"]);

const HAS_VALUE = "isSet";
const NO_VALUE: ReadonlySet<string> = new Set(["is_null", "isNull"]);

/** The condition being lowered, and the fields of the entity that it is about. */
interface Condition {
  text: string;
  fields: object;
}

/** The predicate of a condition on the records of a list. `fields` are those of their entity, by name. */
export function lowerReadFilter(source: string, fields: object = {}): TupleExpr {
  let ast: K1Node;
  try {
    ast = compileExpression(source);
  } catch (error) {
    throw new ReadFilterLoweringError(
      error instanceof Error ? error.message : "could not be parsed",
      source
    );
  }
  return lowerCondition(ast, { text: source, fields });
}

/** Whether the actor has one of these roles, as a predicate. */
export function holdsAnyRole(roles: readonly string[]): TupleExpr {
  const tests = roles.map((role) => ["in", ["literal", role], ACTOR_ROLES]);
  return tests.length === 1 ? tests[0] : ["or", ...tests];
}

/**
 * What a list cannot evaluate in a condition, or undefined when it can evaluate all of it.
 *
 * A list compares fields, literals, attributes of the caller and the time. A condition with
 * anything else in it compiled, and then failed every request that found a record.
 */
export function conditionProblem(node: TupleExpr): string | undefined {
  if (typeof node === "boolean") return undefined;
  if (!Array.isArray(node)) return "it is not a condition";
  const [operator, ...operands] = node as unknown[];
  switch (operator) {
    case "and":
    case "or":
      return firstProblem(operands, conditionProblem);
    case "not":
      return operands.length === 1 ? conditionProblem(operands[0]) : "'not' takes one condition";
    case "get":
      return operandProblem(node);
    case "is_null":
      return operands.length === 1 ? operandProblem(operands[0]) : "'is_null' takes one value";
    default:
      if (typeof operator !== "string" || !COMPARISONS.has(operator)) return `operator '${String(operator)}' is not supported`;
      return operands.length === 2 ? firstProblem(operands, operandProblem) : `'${operator}' takes two values`;
  }
}

function operandProblem(node: unknown): string | undefined {
  if (!Array.isArray(node)) return undefined;
  const [tag, ...path] = node as unknown[];
  const known =
    tag === "get" ? path.length > 0 && path.every((name) => typeof name === "string")
    : tag === "actor" ? path.length === 1 && typeof path[0] === "string"
    : tag === "literal" ? path.length === 1
    : tag === "now" && path.length === 0;
  return known ? undefined : `'${String(tag)}' is not a field, a literal, an attribute of the actor or \`now()\``;
}

function firstProblem(nodes: readonly unknown[], problemOf: (node: unknown) => string | undefined): string | undefined {
  for (const node of nodes) {
    const problem = problemOf(node);
    if (problem) return problem;
  }
  return undefined;
}

function lowerCondition(node: K1Node, source: Condition): TupleExpr {
  if (node !== null && typeof node === "object") {
    if ("$bind" in node) {
      const value = lowerBind(node.$bind, source) as unknown[];
      // A flag of the caller has to be set. An attribute the caller lacks is no value to compare.
      return value[0] === "actor" ? ["==", value, ["literal", true]] : value;
    }
    if ("$expr" in node) return lowerCall(node.$expr, node.args ?? [], source);
  }
  throw new ReadFilterLoweringError("holds a value where it needs a condition", source.text);
}

function lowerOperand(node: K1Node, source: Condition): TupleExpr {
  if (node !== null && typeof node === "object") {
    // `["literal", v]`, so that a text is not taken for the name of a field.
    if ("literal" in node) return ["literal", node.literal];
    if ("$bind" in node) return lowerBind(node.$bind, source);
    if ("$expr" in node && node.$expr === "now" && !node.args?.length) return ["now"];
    if ("$expr" in node && node.$expr === "-" && node.args?.length === 1) {
      const [number] = node.args;
      if (number && "literal" in number && typeof number.literal === "number") return ["literal", -number.literal];
    }
    if ("$expr" in node) {
      throw new ReadFilterLoweringError(
        `compares the result of '${node.$expr}', and a list compares only fields, literals, attributes of the actor and now()`,
        source.text
      );
    }
  }
  throw new ReadFilterLoweringError("compares something that is no value", source.text);
}

function lowerBind(path: string, source: Condition): TupleExpr {
  const segments = path.split(".");
  const root = segments[0];

  if (!root) {
    throw new ReadFilterLoweringError("names an empty field", source.text);
  }
  const rest = segments.slice(1);

  if (root === ACTOR_ROOT) {
    if (rest.length === 0) {
      throw new ReadFilterLoweringError("'actor' on its own is not a value", source.text);
    }
    return ["actor", rest.join(".")];
  }

  if (FOREIGN_ROOTS.has(root) && !(FIELD_NAMES.has(root) && Object.hasOwn(source.fields, root))) {
    throw new ReadFilterLoweringError(
      `'${root}' is not a record field or a property of the caller, so it cannot be used in a readFilter`,
      source.text
    );
  }

  // A record field, possibly nested: `owner.id` -> ["get", "owner", "id"].
  return ["get", ...path.split(".")];
}

function lowerCall(op: string, args: K1Node[], source: Condition): TupleExpr {
  // k1 spells conjunction and disjunction `&&` and `||`; the engine spells them `and` and `or`.
  // k1 also parses `a && b && c` as a binary tree, left-associative, so the arguments arrive
  // already nested: `[["and", a, b], c]`. Flattening is therefore recursive — one level of
  // splicing would leave `["and", ["and", a, b], c]`, which still evaluates correctly and is
  // still the shape nobody expects to find in a debugger.
  if (op === "&&" || op === "and") return flatten("and", args, source);
  if (op === "||" || op === "or") return flatten("or", args, source);

  const [first, second] = args;
  if (first && !second) {
    if (op === "!" || op === "not") return ["not", lowerCondition(first, source)];
    if (NO_VALUE.has(op)) return ["is_null", lowerOperand(first, source)];
    if (op === HAS_VALUE) return ["not", ["is_null", lowerOperand(first, source)]];
  }
  if (first && second && args.length === 2 && COMPARISONS.has(op)) {
    return [op, lowerOperand(first, source), lowerOperand(second, source)];
  }
  // `contains` looks for a part of a text too. The roles of the actor are a list.
  if (op === "contains" && first && second && args.length === 2 && "$bind" in first && first.$bind === ACTOR_ROLES.join(".")) {
    return ["in", lowerOperand(second, source), ACTOR_ROLES];
  }
  throw new ReadFilterLoweringError(`uses '${op}', which a list cannot evaluate`, source.text);
}

/** `["and", a, b, c]`, with any nested `and` spliced into the same list. */
function flatten(connector: "and" | "or", args: K1Node[], source: Condition): TupleExpr {
  const flat: TupleExpr[] = [];
  for (const arg of args) {
    const lowered = lowerCondition(arg, source);
    if (Array.isArray(lowered) && lowered[0] === connector) {
      flat.push(...(lowered.slice(1) as TupleExpr[]));
    } else {
      flat.push(lowered);
    }
  }
  return [connector, ...flat];
}
