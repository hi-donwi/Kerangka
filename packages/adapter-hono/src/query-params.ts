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
import { exactDecimal, isNumeric, type Engine } from "@kerangka/engine-ts";
import { decodeCursor, type CursorPayload } from "./cursor.js";

/**
 * A request the caller sent wrongly before any rule of the model applies: a body that is not JSON,
 * a filter by a field the entity does not have. It is answered 400, or the status it names, and
 * never 500, because nothing failed on the server.
 */
export class BadRequestError extends Error {
  readonly code: string;
  readonly status: 400 | 413;

  constructor(message: string, code: string, status: 400 | 413 = 400) {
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

/** Refuses a filter or a sort by a name that is no property of the entity, or in no known order. */
export function assertQueryFields(
  engine: Engine,
  entityName: string,
  filter: Record<string, unknown> | null | undefined,
  sort?: Record<string, unknown> | null
): void {
  for (const name of [...Object.keys(filter ?? {}), ...Object.keys(sort ?? {})]) {
    if (engine.hasProperty(entityName, name)) continue;
    throw new BadRequestError(`'${name}' is not a field of '${entityName}'.`, "UNKNOWN_FIELD");
  }
  for (const [name, direction] of Object.entries(sort ?? {})) {
    if (direction === "asc" || direction === "desc") continue;
    throw new BadRequestError(`The sort direction of '${name}' must be asc or desc.`, "INPUT_INVALID");
  }
}

const NUMBER_TEXT = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/** The type a property is held as: that of its field, of the key it refers to, or of the server's own. */
function heldType(kir: KIRDocument, entityName: string, name: string, depth = 0): string | undefined {
  const fields = kir.entities[entityName]?.fields;
  if (!fields || !Object.hasOwn(fields, name)) {
    return name === "version" ? "int" : name === "deleted" ? "boolean" : undefined;
  }
  const { type, target = "" } = fields[name] as { type: string; target?: string };
  if (type !== "ref" || depth > 0) return type;
  return heldType(kir, target, kir.entities[target]?.key ?? "id", depth + 1);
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
      const exact = text === undefined ? undefined : exactDecimal(text);
      // One with more digits than a number holds is stored as its text.
      return isNumeric(exact) && typeof exact !== "number" ? String(exact) : exact;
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
      const type = heldType(kir, entityName, name);
      const held = value === null ? null : heldValue(type, value);
      if (held === undefined) throw new BadRequestError(`'${name}' must be a value of type ${type}.`, "INPUT_INVALID");
      return [name, held];
    })
  );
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
