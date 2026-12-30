/**
 * Hosted Hono sub-app factory exposing StudioStoragePort over HTTP (M1-K11a, Sync Contract 4).
 * Enforces verified workforce ActorContext, studio:read/studio:write grants, tenant isolation,
 * CAS preconditions, RFC 9457 error responses, and Cache-Control: no-store on every response.
 * License: Apache-2.0
 */
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  ActorContextError,
  assertActorSurface,
  assertStudioAccess,
  STUDIO_READ_PERMISSION,
  STUDIO_WRITE_PERMISSION,
  type ActorContext,
  type ActorValidationCode,
  type StudioCasResult,
  type StudioEditorPosition,
  type StudioSourceText,
  type StudioStoragePort,
} from "@kerangka/ports";
import { createProblemDetails } from "./problem.js";
import {
  formatRevisionEtag,
  parseOptionalRevisionToken,
  parseRevisionLimit,
  readJsonObject,
  resolveDraftId,
  resolveExpectedRevision,
  resolveStudioScope,
  StudioRequestError,
} from "./studio-request.js";

export type StudioActorResolver = (
  request: Request,
) => ActorContext | null | undefined | Promise<ActorContext | null | undefined>;

export interface StudioStorageAppOptions {
  readonly storage: StudioStoragePort;
  readonly resolveActor: StudioActorResolver;
}

const ACTOR_ERRORS: Readonly<Record<ActorValidationCode, { status: 403 | 422; detail: string }>> = {
  TENANT_REQUIRED: { status: 403, detail: "Actor scope does not match the requested Studio project." },
  PERMISSION_DENIED: { status: 403, detail: "Actor is not permitted on this Studio surface." },
  VALIDATION_FAILED: { status: 422, detail: "Studio request or actor context is invalid." },
};

const hasPermission = (permissions: readonly string[], mode: "read" | "write"): boolean => {
  if (permissions.includes("*") || permissions.includes("studio:*")) return true;
  if (mode === "write") return permissions.includes(STUDIO_WRITE_PERMISSION);
  return permissions.includes(STUDIO_READ_PERMISSION) || permissions.includes(STUDIO_WRITE_PERMISSION);
};

function problem(c: Context, status: ContentfulStatusCode, code: string, detail: string, extra?: Record<string, unknown>): Response {
  const base = createProblemDetails({ status, code, detail, instance: status === 403 ? undefined : c.req.path });
  return c.json(extra ? { ...base, ...extra } : base, status, {
    "Content-Type": "application/problem+json; charset=utf-8",
    "Cache-Control": "no-store",
  });
}

function mapError(c: Context, err: unknown): Response {
  if (err instanceof StudioRequestError) return problem(c, err.status, err.code, err.message, err.extra);
  if (err instanceof ActorContextError) {
    const mapped = ACTOR_ERRORS[err.code] ?? { status: 403 as const, detail: "Actor context rejected." };
    return problem(c, mapped.status, err.code, mapped.detail);
  }
  return problem(c, 500, "INTERNAL_ERROR", "The Studio storage request could not be completed.");
}

function conflict<T>(c: Context, result: Extract<StudioCasResult<T>, { status: "conflict" }>): Response {
  return problem(c, 409, "VERSION_CONFLICT", "Expected revision does not match the current revision.", {
    expectedRevision: result.expectedRevision,
    currentRevision: result.currentRevision,
  });
}

async function auth(resolveActor: StudioActorResolver, req: Request, mode: "read" | "write"): Promise<ActorContext> {
  let raw: ActorContext | null | undefined;
  try {
    raw = await resolveActor(req);
  } catch (err) {
    if (err instanceof ActorContextError) throw err;
    throw new ActorContextError("PERMISSION_DENIED", "Actor context rejected.");
  }
  if (!raw) throw new ActorContextError("PERMISSION_DENIED", "A verified workforce actor is required.");
  const actor = assertActorSurface(raw, "workforce");
  if (!hasPermission(actor.permissions, mode)) {
    throw new ActorContextError("PERMISSION_DENIED", "Actor lacks required Studio permission.", "permissions");
  }
  return actor;
}

async function run(c: Context, action: () => Promise<Response>): Promise<Response> {
  try {
    const res = await action();
    res.headers.set("Cache-Control", "no-store");
    return res;
  } catch (err) {
    return mapError(c, err);
  }
}

function readNote(body: Record<string, unknown>): string | undefined {
  if (body.note === undefined) return undefined;
  if (typeof body.note !== "string") {
    throw new StudioRequestError(422, "VALIDATION_FAILED", "Field 'note' must be a string.");
  }
  return body.note;
}

function jsonWithEtag(c: Context, payload: Record<string, unknown>, status: 200 | 201, rev: string | null): Response {
  return c.json(payload, status, { ETag: formatRevisionEtag(rev), "Cache-Control": "no-store" });
}

export function createStudioStorageApp(options: StudioStorageAppOptions): Hono {
  if (!options?.storage) throw new Error("createStudioStorageApp requires a StudioStoragePort instance.");
  if (typeof options.resolveActor !== "function") throw new Error("createStudioStorageApp requires a resolveActor function.");
  const { storage, resolveActor } = options;
  const app = new Hono();
  app.use("*", async (c, next) => { await next(); c.header("Cache-Control", "no-store"); });
  app.onError((err, c) => mapError(c, err));

  app.get("/draft", (c) => run(c, async () => {
    const actor = await auth(resolveActor, c.req.raw, "read");
    const scope = resolveStudioScope(c, actor);
    assertStudioAccess(actor, scope, "read");
    const draft = await storage.readDraft({ actor, scope, draftId: resolveDraftId(c) });
    if (!draft) return problem(c, 404, "NOT_FOUND", "Studio draft was not found.");
    return jsonWithEtag(c, { draft }, 200, draft.baseRevision);
  }));

  app.put("/draft", (c) => run(c, async () => {
    const actor = await auth(resolveActor, c.req.raw, "write");
    const body = await readJsonObject(c);
    const scope = resolveStudioScope(c, actor, body);
    assertStudioAccess(actor, scope, "write");
    const draftId = resolveDraftId(c, body);
    const expectedRevision = resolveExpectedRevision(c, body);
    const existing = await storage.readDraft({ actor, scope, draftId });
    const currentRevision = existing ? existing.baseRevision : null;
    if (currentRevision !== expectedRevision) {
      return conflict(c, { status: "conflict", code: "VERSION_CONFLICT", expectedRevision, currentRevision });
    }
    const baseRevision = parseOptionalRevisionToken(body.baseRevision, "baseRevision", expectedRevision);
    const draft = await storage.saveDraft({ actor, scope, draftId, baseRevision, sources: body.sources as Record<string, StudioSourceText> });
    return jsonWithEtag(c, { draft }, 200, draft.baseRevision);
  }));

  app.get("/revisions", (c) => run(c, async () => {
    const actor = await auth(resolveActor, c.req.raw, "read");
    const scope = resolveStudioScope(c, actor);
    assertStudioAccess(actor, scope, "read");
    const limit = parseRevisionLimit(c.req.query("limit"));
    const revisions = await storage.listRevisions({ actor, scope, ...(limit !== undefined ? { limit } : {}) });
    return c.json({ revisions }, 200, { "Cache-Control": "no-store" });
  }));

  app.post("/revisions", (c) => run(c, async () => {
    const actor = await auth(resolveActor, c.req.raw, "write");
    const body = await readJsonObject(c);
    const scope = resolveStudioScope(c, actor, body);
    assertStudioAccess(actor, scope, "write");
    const expectedRevision = resolveExpectedRevision(c, body);
    const note = readNote(body);
    const result = await storage.saveRevision({
      actor, scope, expectedRevision, newRevision: body.newRevision as string,
      sources: body.sources as Record<string, StudioSourceText>, ...(note !== undefined ? { note } : {}),
    });
    return result.status === "conflict" ? conflict(c, result) : jsonWithEtag(c, { revision: result.record }, 201, result.record.revision);
  }));

  app.get("/layout", (c) => run(c, async () => {
    const actor = await auth(resolveActor, c.req.raw, "read");
    const scope = resolveStudioScope(c, actor);
    assertStudioAccess(actor, scope, "read");
    const layout = await storage.readEditorLayout({ actor, scope });
    if (!layout) return problem(c, 404, "NOT_FOUND", "Studio editor layout was not found.");
    return jsonWithEtag(c, { layout }, 200, layout.revision);
  }));

  app.put("/layout", (c) => run(c, async () => {
    const actor = await auth(resolveActor, c.req.raw, "write");
    const body = await readJsonObject(c);
    const scope = resolveStudioScope(c, actor, body);
    assertStudioAccess(actor, scope, "write");
    const expectedRevision = resolveExpectedRevision(c, body);
    const result = await storage.saveEditorLayout({
      actor, scope, expectedRevision, newRevision: body.newRevision as string,
      positions: body.positions as Record<string, StudioEditorPosition>,
    });
    return result.status === "conflict" ? conflict(c, result) : jsonWithEtag(c, { layout: result.record }, 200, result.record.revision);
  }));

  return app;
}
