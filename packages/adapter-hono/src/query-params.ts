/**
 * Kerangka request checks, shared by the Hono adapter and the Node server
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 *
 * A filter and a sort name properties, and a page is two numbers. All of them arrive as text from
 * outside, and none was checked: a name went to the store as it came, so a database answered with
 * its own error, and `limit=abc` became `NaN` (ADR-0056).
 */

import { conditionProblem, type KIRDocument } from "@kerangka/compiler";
import { exactDecimal, isNumeric, type ActorContext, type Engine } from "@kerangka/engine-ts";
import { decodeCursor, type CursorPayload } from "./cursor.js";

/**
 * A request the caller sent wrongly before any rule of the model applies: a body that is not JSON,
 * a filter by a field the entity does not have, or by one the caller may not read. It is answered
 * 400, or the status it names, and never 500, because nothing failed on the server.
 */
export class BadRequestError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 413;

  constructor(message: string, code: string, status: 400 | 403 | 413 = 400) {
    super(message);
    this.name = "BadRequestError";
    this.code = code;
    this.status = status;
  }
}

/** The largest request body read when a host names no limit of its own. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export function payloadTooLarge(maxBytes: number): BadRequestError {
  return new BadRequestError(`The request body is larger than ${maxBytes} bytes.`, "PAYLOAD_TOO_LARGE", 413);
}

/** A page size or an offset: a whole number, zero or more. Absent is `fallback`. */
export function pageNumber(value: unknown, name: string, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const text = String(value).trim();
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(number)) {
    throw new BadRequestError(`'${name}' must be a whole number, zero or more.`, "INPUT_INVALID");
  }
  return number;
}

/**
 * Refuses a filter or a sort by a name that is no property of the entity, in no known order, or by
 * a field that the caller may not read. Without an actor the caller is nobody.
 */
export function assertQueryFields(
  engine: Engine,
  entityName: string,
  filter: Record<string, unknown> | null | undefined,
  sort?: Record<string, unknown> | null,
  actor?: ActorContext
): void {
  assertSort(engine, entityName, sort, Object.keys(filter ?? {}));
  assertReadableFields(engine, entityName, [...Object.keys(filter ?? {}), ...Object.keys(sort ?? {})], actor);
}

/** Refuses a sort by a name that is no property of the entity, or in no known order. */
export function assertSort(
  engine: Engine,
  entityName: string,
  sort: Record<string, unknown> | null | undefined,
  alsoNamed: string[] = []
): void {
  for (const name of [...alsoNamed, ...Object.keys(sort ?? {})]) {
    if (engine.hasProperty(entityName, name)) continue;
    throw new BadRequestError(`'${name}' is not a field of '${entityName}'.`, "UNKNOWN_FIELD");
  }
  for (const [name, direction] of Object.entries(sort ?? {})) {
    if (direction === "asc" || direction === "desc") continue;
    throw new BadRequestError(`The sort direction of '${name}' must be asc or desc.`, "INPUT_INVALID");
  }
}

/**
 * Refuses a request to filter or sort by a field that the caller may not read of every record: the
 * records that come back would tell what the field holds (ADR-0076).
 */
export function assertReadableFields(engine: Engine, entityName: string, names: string[], actor: ActorContext | undefined): void {
  for (const name of names) {
    const { allowed, reason = "" } = engine.canUseField(entityName, name, "read", actor);
    if (!allowed) throw new BadRequestError(`A list cannot use '${name}': ${reason}.`, "PERMISSION_DENIED", 403);
  }
}

const NUMBER_TEXT = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/** What a record holds at a name: a field of an entity, or a member of an object type. */
interface Held {
  type: string;
  target?: string;
  element?: Held;
  fields?: Record<string, Held>;
}

/** A property of an entity: a declared field, or one the server keeps. Text, where nothing says. */
function propertyOf(kir: KIRDocument, entityName: string, name: string): Held | undefined {
  const fields = kir.entities[entityName]?.fields as Record<string, Held> | undefined;
  if (fields && Object.hasOwn(fields, name)) return fields[name];
  if (name === "version") return { type: "int" };
  return name === "deleted" ? { type: "boolean" } : undefined;
}

/** The members of a value that is an object: of an embedded entity or a named object type. */
function membersOf(kir: KIRDocument, { type, target = "", fields }: Held): Record<string, Held> | undefined {
  const named = type === "ref" ? target : type;
  if (kir.entities[named]?.embedded) return kir.entities[named]!.fields as Record<string, Held>;
  if (type === "ref") return undefined;
  const types = kir.types as Record<string, { fields?: Record<string, Held> }> | undefined;
  return fields ?? (types && Object.hasOwn(types, type) ? types[type]!.fields : undefined);
}

/** The type a value is compared as: its own, or that of the key it refers to. */
function heldType(kir: KIRDocument, held: Held | undefined, depth = 0): string | undefined {
  if (held?.type !== "ref" || depth > 0) return held?.type;
  const target = held.target ?? "";
  return heldType(kir, propertyOf(kir, target, kir.entities[target]?.key ?? "id"), depth + 1);
}

/** `value` as a record holds it, or `undefined` when it is no value of `type`. */
function heldValue(type: string | undefined, value: unknown): unknown {
  const text = typeof value === "string" ? value.trim() : undefined;
  switch (type) {
    case "int":
    case "integer": {
      const whole = text !== undefined && /^-?\d+$/.test(text) ? Number(text) : value;
      return Number.isSafeInteger(whole) ? whole : undefined;
    }
    case "float":
    case "number":
    case "double": {
      const number = text !== undefined && NUMBER_TEXT.test(text) ? Number(text) : value;
      return Number.isFinite(number) ? number : undefined;
    }
    case "decimal": {
      if (Number.isFinite(value)) return value;
      return text === undefined ? undefined : exactDecimal(text);
    }
    case "bool":
    case "boolean": {
      const word = text?.toLowerCase();
      if (word === "true" || word === "false") return word === "true";
      return typeof value === "boolean" ? value : undefined;
    }
    default:
      return value;
  }
}

/** `value` read as `type`, or the refusal that names the field. Null is a value of every type. */
function readAs(type: string | undefined, value: unknown, name: string): unknown {
  const held = value === null ? null : heldValue(type, value);
  if (held === undefined) throw new BadRequestError(`'${name}' must be a value of type ${type}.`, "INPUT_INVALID");
  return held;
}

/**
 * A filter as a store compares it. A query string holds only text, and `"3"` is not `3`, so text is
 * read as the type of its field.
 */
export function typedFilter(
  kir: KIRDocument,
  entityName: string,
  filter: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(filter ?? {}).map(([name, value]) => {
      const held = readAs(heldType(kir, propertyOf(kir, entityName, name)), value, name);
      // A decimal with more digits than a number holds is stored as its text.
      return [name, isNumeric(held) && typeof held !== "number" ? String(held) : held];
    })
  );
}

const COMPARISONS = new Set(["==", "!=", "<>", "<", "<=", ">", ">=", "in"]);

/**
 * The `where` of a request, held to the fields of the entity: each path names one, and a literal
 * compared with it is read as its type. The conditions of the model do not pass through here.
 */
export function typedWhere(
  kir: KIRDocument,
  engine: Engine,
  entityName: string,
  where: unknown,
  actor?: ActorContext
): unknown {
  /** What a path holds. `undefined` is a value nothing types: a system field, or inside `json`. */
  const at = (path: string[]): Held | undefined => {
    const refuse = () => new BadRequestError(`'${path.join(".")}' is not a field of '${entityName}'.`, "UNKNOWN_FIELD");
    const [first = "", ...members] = path;
    if (!engine.hasProperty(entityName, first)) throw refuse();
    assertReadableFields(engine, entityName, [first], actor);
    let held = propertyOf(kir, entityName, first);
    for (const member of members) {
      if (held?.type === "json" || held?.type === "map") return undefined;
      const inside = held && membersOf(kir, held);
      if (!inside || !Object.hasOwn(inside, member)) throw refuse();
      held = inside[member];
    }
    return held;
  };
  const pathOf = (node: unknown): string[] | undefined =>
    Array.isArray(node) && node[0] === "get" ? (node.slice(1) as string[]) : undefined;
  /** A literal, written bare or as `["literal", value]`, read by `read`. Another node stays. */
  const literal = (node: unknown, read: (value: unknown) => unknown): unknown => {
    if (!Array.isArray(node)) return read(node);
    return node[0] === "literal" ? ["literal", read(node[1])] : node;
  };

  const walk = (node: unknown): unknown => {
    if (!Array.isArray(node)) return node;
    const [operator, ...operands] = node as [string, ...unknown[]];
    if (operator === "literal" || operator === "actor" || operator === "now") return node;
    if (operator === "get") {
      at(operands as string[]);
      return node;
    }
    if (!COMPARISONS.has(operator)) return [operator, ...operands.map(walk)];

    const [left, right] = operands.map(walk);
    const sides = [pathOf(left), pathOf(right)].map((path) => path && { name: path.join("."), held: at(path) });
    const readFor = (side: (typeof sides)[number], held = side?.held) => (value: unknown) =>
      side ? readAs(heldType(kir, held), value, side.name) : value;
    const [first, second] = sides;
    if (operator !== "in") {
      return [operator, literal(left, readFor(second)), literal(right, readFor(first))];
    }
    const listed = (value: unknown) => (Array.isArray(value) ? value.map(readFor(first)) : value);
    return [operator, literal(left, readFor(second, second?.held?.element)), first ? literal(right, listed) : right];
  };

  return where === undefined ? undefined : walk(where);
}

function holdsObject(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(holdsObject);
  return node !== null && typeof node === "object";
}

/** The condition of a `where` parameter. One that cannot be applied is refused, never dropped. */
export function parseWhere(text: string | null | undefined): unknown[] | undefined {
  if (!text) return undefined;
  const refuse = (message: string) => new BadRequestError(message, "QUERY_INVALID");
  let where: unknown;
  try {
    where = JSON.parse(text);
  } catch {
    throw refuse("'where' is not valid JSON.");
  }
  if (!Array.isArray(where)) throw refuse(`'where' must be an array, such as ["==",["get","id"],"a"].`);
  // No condition holds an object, and one in the place of a value has no order or text.
  if (holdsObject(where)) throw refuse("'where' cannot hold an object.");
  const problem = conditionProblem(where as never);
  if (problem) throw refuse(`'where' cannot be applied: ${problem}.`);
  return where;
}

/** The cursor of a request: `null` without one. One that cannot be read is refused. */
export function pageCursor(text: string | undefined): CursorPayload | null {
  if (!text) return null;
  const cursor = decodeCursor(text);
  if (!cursor) throw new BadRequestError("'cursor' is not a cursor that this server gave out.", "INPUT_INVALID");
  return cursor;
}
