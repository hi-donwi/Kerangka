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

import type { Engine } from "@kerangka/engine-ts";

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
