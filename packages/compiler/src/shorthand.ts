/**
 * Kerangka Field Shorthand Parser
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { FieldDefinition } from "./types.js";

/** Scalar field types (PLAN.md section 9.1), aliases included. */
export const PRIMITIVE_TYPES: readonly string[] = [
  "string", "text", "int", "integer", "decimal", "float", "bool", "boolean",
  "date", "datetime", "instant", "time", "uuid", "email", "url", "json", "file",
];

/** Types that take parameters: `enum(...)`, `ref(E)`, `list(T)`. */
export const COMPOSITE_TYPES: readonly string[] = ["enum", "ref", "list"];

/**
 * Parses a string shorthand into a canonical FieldDefinition.
 * Examples:
 *   "string!"
 *   "string! unique"
 *   "ref(Customer)!"
 *   "list(Line)"
 *   "enum(draft, sent, paid, void) = draft"
 *   "decimal(12,2)! >= 0"
 *   "int! >= 0 = 0"
 *   "int! > 0 < 10"       (read as >= 1 and <= 9)
 */
export function parseFieldShorthand(shorthand: string): FieldDefinition {
  let text = shorthand.trim();

  // 1. Extract default value: e.g. " = 0" or " = draft" or " = today()"
  let defaultValue: unknown = undefined;
  const defaultIdx = text.indexOf(" = ");
  if (defaultIdx !== -1) {
    const rawDef = text.substring(defaultIdx + 3).trim();
    text = text.substring(0, defaultIdx).trim();

    if (rawDef === "true") defaultValue = true;
    else if (rawDef === "false") defaultValue = false;
    else if (rawDef === "null") defaultValue = null;
    // An empty list or object is the value it spells, not the text "[]": a list field that
    // defaulted to a string was stored as one and failed the check of its own type.
    else if (rawDef === "[]") defaultValue = [];
    else if (rawDef === "{}") defaultValue = {};
    else if (/^-?\d+(\.\d+)?$/.test(rawDef)) defaultValue = Number(rawDef);
    else defaultValue = rawDef.replace(/^['"]|['"]$/g, "");
  }

  // 2. Extract min constraint: e.g. ">= 0" or ">= 1"
  let min: number | undefined = undefined;
  const minMatch = text.match(/>=\s*(-?\d+(\.\d+)?)/);
  if (minMatch) {
    min = Number(minMatch[1]);
    text = text.replace(minMatch[0], "").trim();
  }

  // 3. Extract max constraint: e.g. "<= 100"
  let max: number | undefined = undefined;
  const maxMatch = text.match(/<=\s*(-?\d+(\.\d+)?)/);
  if (maxMatch) {
    max = Number(maxMatch[1]);
    text = text.replace(maxMatch[0], "").trim();
  }

  // 3b. Exclusive bounds: "> 0" and "< 10". The model has inclusive bounds only, so an exclusive
  // one is read as the inclusive bound next to it on the grid the value can take: `> n` is
  // `>= n + step`. That is exact for an int, a size (a string, a text, a list) and a decimal with
  // a declared scale, whose values lie on a grid. A float has none, so its bound is left in the
  // text, where the validator names it. So is a second lower or upper bound.
  const exclusive = readExclusiveBounds(text, min, max);
  if (exclusive) {
    if (exclusive.min !== undefined) min = exclusive.min;
    if (exclusive.max !== undefined) max = exclusive.max;
    text = exclusive.text;
  }

  // 4. Extract unique modifier
  let unique = false;
  if (/\bunique\b/.test(text)) {
    unique = true;
    text = text.replace(/\bunique\b/, "").trim();
  }

  // 5. Extract required modifier: "!" or "?"
  let required = false;
  if (text.includes("!")) {
    required = true;
    text = text.replace(/!/g, "").trim();
  } else if (text.includes("?")) {
    required = false;
    text = text.replace(/\?/g, "").trim();
  }

  // 6. Parse base type and parameters
  // Ref: ref(Customer) or ref<Customer> or ref(ordering:Order)
  const refMatch = text.match(/^ref(?:<|\()([a-zA-Z0-9_:]+)(?:>|\))$/);
  if (refMatch) {
    return {
      type: "ref",
      target: refMatch[1],
      required,
      ...(unique ? { unique: true } : {}),
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    };
  }

  // List: list(Line) or list<Line> or list<string> or list(billing:Line)
  const listMatch = text.match(/^list(?:<|\()([a-zA-Z0-9_:]+)(?:>|\))$/);
  if (listMatch) {
    const innerName = listMatch[1]!;
    const isPrimitive = PRIMITIVE_TYPES.includes(innerName);
    const element: FieldDefinition = isPrimitive
      ? { type: innerName, required: true }
      : { type: "ref", target: innerName, required: true };

    // `>= 1 <= 3` bounds the number of items. They were parsed above and then dropped here, so a
    // list written in shorthand never had a bound.
    return {
      type: "list",
      element,
      required,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    };
  }

  // Enum: enum(val1, val2, ...)
  const enumMatch = text.match(/^enum\(([^)]+)\)$/);
  if (enumMatch) {
    const values = enumMatch[1]!
      .split(",")
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);

    return {
      type: "enum",
      values,
      required,
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    };
  }

  // Decimal with precision and scale: decimal(12,2)
  const decimalMatch = text.match(/^decimal\((\d+),(\d+)\)$/);
  if (decimalMatch) {
    return {
      type: "decimal",
      precision: parseInt(decimalMatch[1]!, 10),
      scale: parseInt(decimalMatch[2]!, 10),
      required,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(unique ? { unique: true } : {}),
      ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    };
  }

  // Normalize aliases
  let baseType = text;
  if (baseType === "bool") baseType = "boolean";
  if (baseType === "timestamp") baseType = "datetime";

  return {
    type: baseType,
    required,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(unique ? { unique: true } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
  };
}

/** How many decimals the values of a type can have, so the step between two of them is 10^-n. */
function gridDecimals(type: string): number | undefined {
  if (type === "int" || type === "integer" || type === "string" || type === "text") return 0;
  if (/^list(?:<|\()/.test(type)) return 0;
  const decimal = type.match(/^decimal\((\d+),(\d+)\)$/);
  return decimal ? Number(decimal[2]) : undefined;
}

/** `floor(value * 10^decimals)` of a plain decimal number, and whether nothing was rounded away. */
function scaled(value: string, decimals: number): { floor: bigint; exact: boolean } {
  const negative = value.startsWith("-");
  const [whole = "0", fraction = ""] = value.replace(/^-/, "").split(".");
  const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
  const exact = /^0*$/.test(fraction.slice(decimals));
  const magnitude = BigInt(whole + kept);
  return { floor: negative ? (exact ? -magnitude : -magnitude - 1n) : magnitude, exact };
}

/** `units / 10^decimals`, written out so that no float arithmetic is involved. */
function fromScaled(units: bigint, decimals: number): number {
  const sign = units < 0n ? "-" : "";
  const digits = (units < 0n ? -units : units).toString().padStart(decimals + 1, "0");
  const cut = digits.length - decimals;
  return Number(`${sign}${digits.slice(0, cut)}${decimals > 0 ? "." + digits.slice(cut) : ""}`);
}

/**
 * Reads `> n` and `< n` out of the text left of a field shorthand, as the inclusive bounds they
 * come to for the type that is left. Returns nothing when there is no exclusive bound, or when
 * one cannot be read: then the text stays as it is and the validator says why.
 */
function readExclusiveBounds(
  text: string,
  min: number | undefined,
  max: number | undefined
): { text: string; min?: number; max?: number } | undefined {
  const lower = text.match(/>\s*(-?\d+(?:\.\d+)?)/);
  const upper = text.match(/<\s*(-?\d+(?:\.\d+)?)/);
  if (!lower && !upper) return undefined;
  if ((lower && min !== undefined) || (upper && max !== undefined)) return undefined;

  let rest = text;
  if (lower) rest = rest.replace(lower[0], "");
  if (upper) rest = rest.replace(upper[0], "");
  rest = rest.replace(/[!?]/g, "").replace(/\bunique\b/, "").trim();
  const decimals = gridDecimals(rest);
  if (decimals === undefined) return undefined;

  const result: { text: string; min?: number; max?: number } = { text: text };
  if (lower) {
    result.min = fromScaled(scaled(lower[1]!, decimals).floor + 1n, decimals);
    result.text = result.text.replace(lower[0], "").trim();
  }
  if (upper) {
    const { floor, exact } = scaled(upper[1]!, decimals);
    result.max = fromScaled(exact ? floor - 1n : floor, decimals);
    result.text = result.text.replace(upper[0], "").trim();
  }
  return result;
}

/**
 * Normalizes a field definition from either a shorthand string or an object.
 */
export function normalizeField(input: string | FieldDefinition): FieldDefinition {
  if (typeof input === "string") {
    return parseFieldShorthand(input);
  }

  // If already an object, its `type` might contain shorthand e.g. "decimal(12,2)"
  let base = { ...input };
  if (base.type && (base.type.includes("(") || base.type.includes("!") || base.type.includes("?"))) {
    const parsed = parseFieldShorthand(base.type);
    base = { ...parsed, ...base, type: parsed.type };
  }

  if (base.required === undefined) {
    base.required = false;
  }

  return base;
}
