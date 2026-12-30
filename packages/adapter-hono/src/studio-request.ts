/**
 * Request, scope, and precondition parsing helpers for hosted StudioStoragePort routes.
 * Pure, fail-closed, zero Node imports.
 *
 * License: Apache-2.0
 */

import type { Context } from "hono";
import {
  ActorContextError,
  assertStudioToken,
  type ActorContext,
  type StudioProjectScope,
} from "@kerangka/ports";

const MAX_REVISION_LIMIT = 500;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export class StudioRequestError extends Error {
  constructor(
    readonly status: 403 | 409 | 422 | 428,
    readonly code: "TENANT_REQUIRED" | "PERMISSION_DENIED" | "VALIDATION_FAILED" | "PRECONDITION_REQUIRED" | "VERSION_CONFLICT",
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "StudioRequestError";
  }
}

export function formatRevisionEtag(revision: string | null): string {
  return `"${revision ?? "null"}"`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    throw new StudioRequestError(422, "VALIDATION_FAILED", "Request body must be valid JSON.");
  }
  if (!isPlainObject(parsed)) {
    throw new StudioRequestError(422, "VALIDATION_FAILED", "Request body must be a JSON object.");
  }
  return parsed;
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new StudioRequestError(422, "VALIDATION_FAILED", `Field '${field}' must be a non-empty string.`);
  }
  return value.trim();
}

function pickConsistent(
  field: string,
  candidates: readonly (string | undefined)[],
  conflictStatus: 403 | 422,
  conflictCode: "TENANT_REQUIRED" | "VALIDATION_FAILED",
): string | undefined {
  const present = candidates.filter((v): v is string => v !== undefined);
  if (present.length === 0) return undefined;
  const first = present[0];
  for (const item of present.slice(1)) {
    if (item !== first) {
      throw new StudioRequestError(conflictStatus, conflictCode, `Conflicting values for '${field}'.`);
    }
  }
  return first;
}

export function resolveStudioScope(
  c: Context,
  actor: ActorContext,
  body?: Record<string, unknown>,
): StudioProjectScope {
  const bodyScope = body && isPlainObject(body.scope) ? body.scope : undefined;
  const orgId = pickConsistent(
    "orgId",
    [
      readOptionalString(c.req.query("orgId"), "orgId"),
      readOptionalString(bodyScope?.orgId, "scope.orgId"),
      readOptionalString(body?.orgId, "orgId"),
    ],
    403,
    "TENANT_REQUIRED",
  ) ?? actor.orgId;
  const workspaceId = pickConsistent(
    "workspaceId",
    [
      readOptionalString(c.req.query("workspaceId"), "workspaceId"),
      readOptionalString(bodyScope?.workspaceId, "scope.workspaceId"),
      readOptionalString(body?.workspaceId, "workspaceId"),
    ],
    403,
    "TENANT_REQUIRED",
  ) ?? actor.workspaceId;
  const projectId = pickConsistent(
    "projectId",
    [
      readOptionalString(c.req.query("projectId"), "projectId"),
      readOptionalString(bodyScope?.projectId, "scope.projectId"),
      readOptionalString(body?.projectId, "projectId"),
    ],
    422,
    "VALIDATION_FAILED",
  );
  if (!projectId) {
    throw new ActorContextError("TENANT_REQUIRED", "Studio scope requires a non-empty projectId.");
  }
  return { orgId, workspaceId, projectId };
}

export function resolveDraftId(c: Context, body?: Record<string, unknown>): string {
  const draftId = pickConsistent(
    "draftId",
    [
      readOptionalString(c.req.query("draftId"), "draftId"),
      readOptionalString(body?.draftId, "draftId"),
    ],
    422,
    "VALIDATION_FAILED",
  );
  return assertStudioToken(draftId, "draftId");
}

function parseIfMatchHeader(raw: string | undefined): { present: boolean; value: string | null } {
  if (raw === undefined || raw.trim().length === 0) return { present: false, value: null };
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed.startsWith("W/")) {
    throw new StudioRequestError(422, "VALIDATION_FAILED", "Wildcard or weak If-Match values are not supported.");
  }
  const quoted = trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2;
  const unwrapped = quoted ? trimmed.slice(1, -1) : trimmed;
  if (unwrapped.includes("\"") || CONTROL_CHAR_RE.test(unwrapped)) {
    throw new StudioRequestError(422, "VALIDATION_FAILED", "Invalid If-Match header format.");
  }
  if (unwrapped === "null") return { present: true, value: null };
  return { present: true, value: assertStudioToken(unwrapped, "If-Match") };
}

function parseBodyExpectedRevision(body: Record<string, unknown>): { present: boolean; value: string | null } {
  if (!Object.hasOwn(body, "expectedRevision") || body.expectedRevision === undefined) {
    return { present: false, value: null };
  }
  if (body.expectedRevision === null) return { present: true, value: null };
  return { present: true, value: assertStudioToken(body.expectedRevision, "expectedRevision") };
}

export function resolveExpectedRevision(c: Context, body: Record<string, unknown>): string | null {
  const header = parseIfMatchHeader(c.req.header("If-Match"));
  const field = parseBodyExpectedRevision(body);
  if (header.present && field.present && header.value !== field.value) {
    throw new StudioRequestError(422, "VALIDATION_FAILED", "Conflicting If-Match header and expectedRevision field.");
  }
  if (header.present) return header.value;
  if (field.present) return field.value;
  throw new StudioRequestError(428, "PRECONDITION_REQUIRED", "If-Match header or expectedRevision is required.");
}

export function parseOptionalRevisionToken(value: unknown, field: string, fallback: string | null): string | null {
  if (value === undefined) return fallback;
  if (value === null) return null;
  return assertStudioToken(value, field);
}

export function parseRevisionLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new StudioRequestError(422, "VALIDATION_FAILED", "Query parameter 'limit' must be a positive integer.");
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_REVISION_LIMIT) {
    throw new StudioRequestError(422, "VALIDATION_FAILED", `Query parameter 'limit' must be between 1 and ${MAX_REVISION_LIMIT}.`);
  }
  return value;
}
