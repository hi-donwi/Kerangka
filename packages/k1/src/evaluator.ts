/**
 * Kerangka K1 Expression Evaluator
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import {
  CallNode,
  EvalContext,
  ExprNode,
  K1EvaluationError,
} from "./types.js";
import { K1_FUNCTIONS, K1_OPERATORS } from "./builtins.js";
import { DecimalMath, compareNumeric, isNumeric, sameScalar, type Numeric } from "./decimal.js";
import {
  addDays,
  diffDays,
  addDuration,
  today as temporalToday,
  nowInstant,
} from "./temporal.js";

/** Marks the scope of one row of `sum` or `avg`, where a bare name is a name of the row alone. */
const ROW = Symbol("row");

/** The scope one row is evaluated in: its fields by name, and the outer record as `record`. */
function rowScope(ctx: EvalContext, item: unknown): EvalContext {
  const names = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : { item };
  return { ...ctx, ...names, record: ctx.record, [ROW]: true } as EvalContext;
}

/** The object a bare name belongs to when the context itself does not have it. */
function holderOf(name: string, ctx: EvalContext): Record<string, unknown> | undefined {
  if (ROW in ctx) return undefined;
  for (const held of [ctx.record, ctx.state, ctx.data]) {
    if (typeof held === "object" && held !== null && name in held) return held as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Resolves a dot/bracket path against an evaluation context.
 * E.g. "lines[0].amount" or "discountRate"
 */
export function resolvePath(path: string, ctx: EvalContext): unknown {
  // If the path is a direct key in ctx, or in the record it is about
  if (path in ctx) {
    return ctx[path];
  }
  const direct = holderOf(path, ctx);
  if (direct) {
    return direct[path];
  }

  // Tokenize path segments: e.g. "lines[0].amount" -> ["lines", 0, "amount"]
  const segments: (string | number)[] = [];
  const regex = /([a-zA-Z_][a-zA-Z0-9_]*)|\[(\d+)\]|\[['"]([^'"]+)['"]\]/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(path)) !== null) {
    if (match[1] !== undefined) {
      segments.push(match[1]);
    } else if (match[2] !== undefined) {
      segments.push(parseInt(match[2], 10));
    } else if (match[3] !== undefined) {
      segments.push(match[3]);
    }
  }

  if (segments.length === 0) {
    return null;
  }

  // Choose starting root: ctx, or ctx.record, or ctx.state
  let current: unknown = ctx;
  const firstSeg = segments[0] as string;

  if (!(firstSeg in ctx)) {
    current = holderOf(firstSeg, ctx) ?? ctx;
  }

  for (const seg of segments) {
    if (current === null || current === undefined) {
      return null;
    }
    if (typeof current === "object") {
      current = (current as Record<string | number, unknown>)[seg];
    } else {
      return null;
    }
  }

  return current ?? null;
}

/**
 * Evaluates an AST expression node in an execution context.
 */
export function evaluate(node: ExprNode, ctx: EvalContext = {}): unknown {
  // 1. Literal
  if ("literal" in node) {
    return node.literal;
  }

  // 2. Bind (Path)
  if ("$bind" in node) {
    return resolvePath(node.$bind, ctx);
  }

  // 3. Expression / Function call
  if ("$expr" in node) {
    return evaluateCall(node, ctx);
  }

  throw new K1EvaluationError("Invalid expression node", "INVALID_NODE");
}

/** Every name the evaluator implements itself, which a host function therefore cannot take. */
const BUILT_IN = new Set([
  ...K1_FUNCTIONS, ...K1_OPERATORS,
  "add", "subtract", "multiply", "divide", "mod", "lt", "lte", "gt", "gte", "if", "in",
]);

function evaluateCall(node: CallNode, ctx: EvalContext): unknown {
  const op = node.$expr;
  const args = node.args;

  // Unary operators
  if (args.length === 1) {
    if (op === "!" || op === "not") {
      const val = evaluate(args[0]!, ctx);
      return !val;
    }
    if (op === "-" || op === "neg") {
      const val = evaluate(args[0]!, ctx);
      if (val === null || val === undefined) return null;
      if (isNumeric(val)) return DecimalMath.negate(val);
      throw new K1EvaluationError(`Cannot apply unary negation to non-number ${typeof val}`, "TYPE_ERROR");
    }
  }

  // Binary logical operators (short-circuiting)
  if (op === "||" || op === "or") {
    const left = evaluate(args[0]!, ctx);
    if (Boolean(left)) return left;
    return evaluate(args[1]!, ctx);
  }

  if (op === "&&" || op === "and") {
    const left = evaluate(args[0]!, ctx);
    if (!Boolean(left)) return left;
    return evaluate(args[1]!, ctx);
  }

  // Conditional / Ternary (UIDL 'if')
  if (op === "if") {
    const cond = evaluate(args[0]!, ctx);
    if (Boolean(cond)) {
      return args[1] !== undefined ? evaluate(args[1], ctx) : null;
    } else {
      return args[2] !== undefined ? evaluate(args[2], ctx) : null;
    }
  }

  // Functions that read their own arguments: the second one of `sum` means something only on a row.
  switch (op) {
    case "concat": {
      const evaluatedArgs = args.map((a) => evaluate(a, ctx));
      if (evaluatedArgs.some((a) => a === null || a === undefined)) {
        return null;
      }
      return evaluatedArgs.map(String).join("");
    }
    case "coalesce": {
      for (const arg of args) {
        const val = evaluate(arg, ctx);
        if (val !== null && val !== undefined) return val;
      }
      return null;
    }
    case "sum": {
      const rows = args[0] ? evaluate(args[0], ctx) : null;
      if (!Array.isArray(rows)) return 0;
      const mapperNode = args[1];
      let total: Numeric = 0;
      for (const item of rows) {
        let val: unknown = item;
        if (mapperNode) {
          if ("literal" in mapperNode && typeof mapperNode.literal === "string") {
            val = typeof item === "object" && item !== null ? (item as Record<string, unknown>)[mapperNode.literal] : item;
          } else {
            val = evaluate(mapperNode, rowScope(ctx, item));
          }
        }
        if (isNumeric(val) && !Number.isNaN(val)) {
          total = DecimalMath.add(total, val);
        }
      }
      return total;
    }
    case "avg": {
      const rows = args[0] ? evaluate(args[0], ctx) : null;
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      const total = evaluateCall({ $expr: "sum", args }, ctx) as Numeric;
      return DecimalMath.div(total, rows.length);
    }
  }

  // Host-supplied functions (decision tables, extensions). A built-in operator or function can
  // never be shadowed by a model-level name.
  if (!BUILT_IN.has(op)) {
    const custom = ctx.functions?.[op];
    if (custom) return custom(args.map((arg) => evaluate(arg, ctx)));
    throw new K1EvaluationError(`Unknown function or operator '${op}'`, "UNKNOWN_OPERATOR");
  }

  // Evaluate operands for arithmetic and comparisons
  const left = args[0] ? evaluate(args[0], ctx) : null;
  const right = args[1] ? evaluate(args[1], ctx) : null;

  // Equality (Three-valued logic rules from spec/semantics/expressions.md §3)
  if (op === "==" || op === "eq") {
    if (left === null && right === null) return true;
    if (left === null || right === null) return false;
    return sameScalar(left, right);
  }

  if (op === "!=" || op === "neq") {
    if (left === null && right === null) return false;
    if (left === null || right === null) return true;
    return !sameScalar(left, right);
  }

  // Null propagation in arithmetic: returns null if either operand is null
  if (["+", "-", "*", "/", "%", "add", "subtract", "multiply", "divide", "mod"].includes(op)) {
    if (left === null || right === null || left === undefined || right === undefined) {
      return null;
    }
    if (!isNumeric(left) || !isNumeric(right)) {
      // Date arithmetic: date + ISO duration (spec/semantics/temporal.md §4.2)
      if ((op === "+" || op === "add") && typeof left === "string" && typeof right === "string") {
        if (/^\d{4}-\d{2}-\d{2}/.test(left) && /^([+-])?P/i.test(right)) {
          return addDuration(left, right);
        }
        return left + right;
      }
      if ((op === "-" || op === "subtract") && typeof left === "string" && typeof right === "string") {
        if (/^\d{4}-\d{2}-\d{2}/.test(left) && /^([+-])?P/i.test(right)) {
          const negatedDuration = right.startsWith("-") ? right.slice(1) : `-${right}`;
          return addDuration(left, negatedDuration);
        }
      }
      throw new K1EvaluationError(`Arithmetic operator '${op}' expects numeric operands`, "TYPE_ERROR");
    }

    switch (op) {
      case "+":
      case "add":
        return DecimalMath.add(left, right);
      case "-":
      case "subtract":
        return DecimalMath.sub(left, right);
      case "*":
      case "multiply":
        return DecimalMath.mul(left, right);
      case "/":
      case "divide":
        return DecimalMath.div(left, right);
      case "%":
      case "mod":
        return DecimalMath.mod(left, right);
    }
  }

  // Relational comparisons: false if either is null
  if (["<", "<=", ">", ">=", "lt", "lte", "gt", "gte"].includes(op)) {
    if (left === null || right === null || left === undefined || right === undefined) {
      return false;
    }
    if (isNumeric(left) && isNumeric(right)) {
      const order = compareNumeric(left, right);
      switch (op) {
        case "<":
        case "lt":
          return order < 0;
        case "<=":
        case "lte":
          return order <= 0;
        case ">":
        case "gt":
          return order > 0;
        default:
          return order >= 0;
      }
    }
    if (typeof left !== typeof right) {
      return false;
    }
    switch (op) {
      case "<":
      case "lt":
        return (left as number) < (right as number);
      case "<=":
      case "lte":
        return (left as number) <= (right as number);
      case ">":
      case "gt":
        return (left as number) > (right as number);
      case ">=":
      case "gte":
        return (left as number) >= (right as number);
    }
  }

  // Built-in functions
  switch (op) {
    // Mathematical
    case "abs": {
      if (left === null) return null;
      if (isNumeric(left)) return DecimalMath.abs(left);
      throw new K1EvaluationError("abs() requires a number", "TYPE_ERROR");
    }
    case "round": {
      if (left === null) return null;
      if (isNumeric(left)) {
        const decimals = typeof right === "number" ? right : 0;
        return DecimalMath.round(left, decimals);
      }
      throw new K1EvaluationError("round() requires a number", "TYPE_ERROR");
    }
    case "ceil": {
      if (left === null) return null;
      if (isNumeric(left)) return DecimalMath.ceil(left);
      throw new K1EvaluationError("ceil() requires a number", "TYPE_ERROR");
    }
    case "floor": {
      if (left === null) return null;
      if (isNumeric(left)) return DecimalMath.floor(left);
      throw new K1EvaluationError("floor() requires a number", "TYPE_ERROR");
    }
    case "min": {
      if (left === null || right === null) return null;
      if (isNumeric(left) && isNumeric(right)) return DecimalMath.min(left, right);
      throw new K1EvaluationError("min() requires numeric arguments", "TYPE_ERROR");
    }
    case "max": {
      if (left === null || right === null) return null;
      if (isNumeric(left) && isNumeric(right)) return DecimalMath.max(left, right);
      throw new K1EvaluationError("max() requires numeric arguments", "TYPE_ERROR");
    }
    case "clamp": {
      if (left === null) return null;
      const minVal = right;
      const maxVal = args[2] !== undefined ? evaluate(args[2], ctx) : null;
      if (isNumeric(left) && isNumeric(minVal) && isNumeric(maxVal)) {
        return DecimalMath.min(DecimalMath.max(left, minVal), maxVal);
      }
      throw new K1EvaluationError("clamp() requires numeric arguments (val, min, max)", "TYPE_ERROR");
    }
    case "pow":
    case "power": {
      if (left === null || right === null) return null;
      if (isNumeric(left) && isNumeric(right)) {
        return DecimalMath.pow(left, right);
      }
      throw new K1EvaluationError("pow() requires numeric arguments", "TYPE_ERROR");
    }
    case "sqrt": {
      if (left === null) return null;
      if (isNumeric(left)) {
        if (compareNumeric(left, 0) < 0) throw new K1EvaluationError("sqrt() cannot take negative numbers", "DOMAIN_ERROR");
        return DecimalMath.approximate(Math.sqrt(Number(left)));
      }
      throw new K1EvaluationError("sqrt() requires a number", "TYPE_ERROR");
    }
    case "exp": {
      if (left === null) return null;
      if (isNumeric(left)) {
        return DecimalMath.approximate(Math.exp(Number(left)));
      }
      throw new K1EvaluationError("exp() requires a number", "TYPE_ERROR");
    }
    case "log": {
      if (left === null) return null;
      if (isNumeric(left)) {
        if (compareNumeric(left, 0) <= 0) throw new K1EvaluationError("log() requires positive numbers", "DOMAIN_ERROR");
        return DecimalMath.approximate(Math.log(Number(left)));
      }
      throw new K1EvaluationError("log() requires a positive number", "TYPE_ERROR");
    }
    case "log10": {
      if (left === null) return null;
      if (isNumeric(left)) {
        if (compareNumeric(left, 0) <= 0) throw new K1EvaluationError("log10() requires positive numbers", "DOMAIN_ERROR");
        return DecimalMath.approximate(Math.log10(Number(left)));
      }
      throw new K1EvaluationError("log10() requires a positive number", "TYPE_ERROR");
    }

    // String
    case "lower": {
      if (left === null) return null;
      return String(left).toLowerCase();
    }
    case "upper": {
      if (left === null) return null;
      return String(left).toUpperCase();
    }
    case "trim": {
      if (left === null) return null;
      return String(left).trim();
    }
    case "len": {
      if (left === null) return 0;
      // Characters, not the UTF-16 units a string is stored in (spec/semantics/strings.md).
      if (typeof left === "string") return [...left].length;
      return Array.isArray(left) ? left.length : 0;
    }
    case "contains": {
      if (left === null || right === null) return false;
      if (typeof left === "string") return left.includes(String(right));
      if (Array.isArray(left)) return left.some((entry) => sameScalar(entry, right));
      return false;
    }

    // Collection aggregates
    case "count": {
      if (left === null || left === undefined) return 0;
      if (Array.isArray(left)) return left.length;
      return 0;
    }

    // Contextual & State
    case "isSet": {
      return left !== null && left !== undefined;
    }
    case "isUnchanged": {
      const fieldName = typeof left === "string" ? left : "";
      if (ctx.initial && typeof ctx.initial === "object") {
        const initialVal = (ctx.initial as Record<string, unknown>)[fieldName];
        const currentVal = resolvePath(fieldName, ctx);
        return sameScalar(initialVal, currentVal);
      }
      return true;
    }
    case "startsWith": {
      if (left === null || right === null) return false;
      return String(left).startsWith(String(right));
    }
    case "in": {
      if (left === null || right === null) return false;
      if (Array.isArray(right)) return right.some((entry) => sameScalar(entry, left));
      return false;
    }
    case "today": {
      const tz = typeof left === "string" ? left : (ctx.$timezone ?? (typeof ctx.timezone === "string" ? ctx.timezone : "UTC"));
      return temporalToday(tz, ctx.now);
    }
    case "now": {
      return nowInstant(ctx.now);
    }
    case "addDays": {
      if (left === null || left === undefined || right === null || right === undefined) return null;
      if (typeof right !== "number") {
        throw new K1EvaluationError("addDays() requires a number of days as second argument", "TYPE_ERROR");
      }
      return addDays(String(left), right);
    }
    case "diffDays": {
      if (left === null || left === undefined || right === null || right === undefined) return null;
      return diffDays(String(left), String(right));
    }
    case "addDuration": {
      if (left === null || left === undefined || right === null || right === undefined) return null;
      return addDuration(String(left), String(right));
    }

    default:
      throw new K1EvaluationError(`Unknown function or operator '${op}'`, "UNKNOWN_OPERATOR");
  }
}
