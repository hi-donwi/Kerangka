/** HTTP boundary for human decisions. License: Apache-2.0 */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  ActorContextError, HumanTaskConflictError, assertTaskText, type HumanTask,
} from "@kerangka/ports";
import { createProblemDetails } from "./problem.js";
import { BadRequestError } from "./query-params.js";
import { readJsonBody } from "./request-body.js";

export type TaskChange =
  | { readonly action: "claim" | "release" }
  | { readonly action: "escalate"; readonly escalatedTo: string; readonly reason?: string }
  | { readonly action: "decide"; readonly decision: string; readonly reason?: string };

export class TaskRequestError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string) {
    super(message);
  }
}

export function taskForbidden(): never {
  throw new ActorContextError("PERMISSION_DENIED", "Human task access denied.");
}

export function taskNotFound(): never {
  throw new TaskRequestError(404, "NOT_FOUND", "Human task not found.");
}

function invalid(): never {
  throw new ActorContextError("VALIDATION_FAILED", "Invalid human task request.");
}

function failure(err: unknown): TaskRequestError {
  if (err instanceof TaskRequestError) return err;
  if (err instanceof BadRequestError) return new TaskRequestError(err.status, err.code, "Invalid request body.");
  if (err instanceof HumanTaskConflictError) {
    return new TaskRequestError(409, err.code, "Human task revision or state has changed.");
  }
  if (err instanceof ActorContextError) {
    return err.code === "VALIDATION_FAILED"
      ? new TaskRequestError(422, err.code, "Invalid human task request.")
      : new TaskRequestError(403, err.code, "Human task access denied.");
  }
  return new TaskRequestError(500, "INTERNAL_ERROR", "Could not process the human task request.");
}

export function taskProblem(err: unknown): Response {
  const { status, code, message } = failure(err);
  const traceId = crypto.randomUUID();
  const problem = createProblemDetails({
    status, code, detail: message, instance: "urn:uuid:" + traceId,
    ...(status === 401 ? { title: "Unauthorized" } : {}),
  });
  return Response.json({ ...problem, traceId, errors: [] }, {
    status, headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" },
  });
}

export function taskEtag(task: Pick<HumanTask, "generation" | "version">): string {
  return `"g${task.generation}-v${task.version}"`;
}

export function taskPrecondition(c: Context) {
  const value = c.req.header("If-Match");
  if (!value) throw new TaskRequestError(428, "PRECONDITION_REQUIRED", "A strong task ETag is required.");
  const match = /^"g([1-9]\d*)-v([1-9]\d*)"$/.exec(value);
  if (!match) invalid();
  const expectedGeneration = Number(match[1]);
  const expectedVersion = Number(match[2]);
  if (!Number.isSafeInteger(expectedGeneration) || !Number.isSafeInteger(expectedVersion)) invalid();
  return { expectedGeneration, expectedVersion };
}

export async function taskChange(c: Context, action: TaskChange["action"]): Promise<TaskChange> {
  const mediaType = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") invalid();
  const body = await readJsonBody(c);
  if (action === "claim" || action === "release") {
    if (Object.keys(body).length) invalid();
    return { action };
  }
  const field = action === "escalate" ? "escalatedTo" : "decision";
  if (Object.keys(body).some((key) => key !== field && key !== "reason")) invalid();
  const value = assertTaskText(body[field], field);
  const reason = body.reason === undefined ? undefined : assertTaskText(body.reason, "reason");
  return action === "escalate" ? { action, escalatedTo: value, reason } : { action, decision: value, reason };
}
