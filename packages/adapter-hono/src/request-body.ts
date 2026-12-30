/** Shared HTTP JSON object decoder. License: Apache-2.0 */
import type { Context } from "hono";
import { BadRequestError } from "./query-params.js";

/**
 * The request body as an object. An empty body is an empty object, so a create with no body still
 * answers 422 with the fields it lacks. A body that is not JSON, or JSON that is not an object,
 * answers 400 (`INVALID_JSON`, `INVALID_BODY`); it used to read as `{}`, so a broken request
 * looked like a rule of the model failing, and an action ran as if it had been sent no input.
 */
export async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestError("The request body is not valid JSON.", "INVALID_JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequestError("The request body must be a JSON object.", "INVALID_BODY");
  }
  return parsed as Record<string, unknown>;
}
