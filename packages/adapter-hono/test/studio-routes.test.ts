import { describe, expect, it } from "vitest";
import {
  ActorContextError,
  MemoryStudioStorage,
  type ActorContext,
  type StudioSourceText,
} from "@kerangka/ports";
import { createStudioStorageApp } from "../src/index.js";
import { createProblemDetails, getDefaultTitle } from "../src/problem.js";

const SAMPLE_SOURCES: Record<string, StudioSourceText> = {
  "model.json": { format: "json", text: "{\"app\":\"demo\"}" },
};

const writerA: ActorContext = {
  actorKind: "workforce",
  principalId: "editor-a",
  orgId: "org-a",
  workspaceId: "ws-a",
  portalTenantId: null,
  portalAppId: null,
  linkedPartyId: null,
  roles: ["editor"],
  unitIds: ["platform"],
  policyVersion: "2026-12-30",
  permissions: ["studio:read", "studio:write"],
};

const readerA: ActorContext = {
  ...writerA,
  principalId: "viewer-a",
  permissions: ["studio:read"],
};

const noPermA: ActorContext = {
  ...writerA,
  principalId: "guest-staff",
  permissions: ["orders:read"],
};

const portalActor: ActorContext = {
  ...writerA,
  actorKind: "portal_user",
  principalId: "buyer-1",
  portalTenantId: "pt-1",
  portalAppId: "trade",
  linkedPartyId: "party-1",
};

const writerB: ActorContext = {
  ...writerA,
  principalId: "editor-b",
  orgId: "org-b",
  workspaceId: "ws-b",
};

async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("content-type")).toContain("application/problem+json");
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  return body;
}

describe("createStudioStorageApp (M1-K11a)", () => {
  it("fails closed when actor is missing, throws, or is malformed", async () => {
    const storage = new MemoryStudioStorage();
    const nullApp = createStudioStorageApp({ storage, resolveActor: () => null });
    await expectProblem(await nullApp.request("/draft?projectId=p1&draftId=d1"), 403, "PERMISSION_DENIED");

    const throwingApp = createStudioStorageApp({
      storage,
      resolveActor: () => { throw new Error("INTERNAL_SECRET_TOKEN=leaked"); },
    });
    const res = await throwingApp.request("/revisions?projectId=p1");
    const body = await expectProblem(res, 403, "PERMISSION_DENIED");
    expect(JSON.stringify(body)).not.toContain("INTERNAL_SECRET_TOKEN");

    const invalidApp = createStudioStorageApp({
      storage,
      resolveActor: () => { throw new ActorContextError("VALIDATION_FAILED", "bad actor"); },
    });
    await expectProblem(await invalidApp.request("/layout?projectId=p1"), 422, "VALIDATION_FAILED");
  });

  it("ignores spoofed X-* context headers", async () => {
    const storage = new MemoryStudioStorage();
    const unauth = createStudioStorageApp({ storage, resolveActor: () => null });
    const res = await unauth.request("/draft?projectId=p1&draftId=d1", {
      headers: {
        "X-Actor-Id": "admin",
        "X-Actor-Roles": "owner",
        "X-Tenant-Id": "ws-a",
        "X-Org-Id": "org-a",
        "X-Workspace-Id": "ws-a",
      },
    });
    await expectProblem(res, 403, "PERMISSION_DENIED");

    await storage.saveDraft({
      actor: writerA,
      scope: { orgId: "org-a", workspaceId: "ws-a", projectId: "p1" },
      draftId: "d1",
      baseRevision: "rev-1",
      sources: SAMPLE_SOURCES,
    });
    const appA = createStudioStorageApp({ storage, resolveActor: () => writerA });
    const okRes = await appA.request("/draft?projectId=p1&draftId=d1", {
      headers: { "X-Org-Id": "org-b", "X-Workspace-Id": "ws-b", "X-Actor-Id": "evil" },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects non-workforce surfaces and missing studio permissions", async () => {
    const storage = new MemoryStudioStorage();
    const portalApp = createStudioStorageApp({ storage, resolveActor: () => portalActor });
    await expectProblem(await portalApp.request("/draft?projectId=p1&draftId=d1"), 403, "PERMISSION_DENIED");

    const noPermApp = createStudioStorageApp({ storage, resolveActor: () => noPermA });
    await expectProblem(await noPermApp.request("/revisions?projectId=p1"), 403, "PERMISSION_DENIED");
    await expectProblem(await noPermApp.request("/layout?projectId=p1"), 403, "PERMISSION_DENIED");

    const readOnlyApp = createStudioStorageApp({ storage, resolveActor: () => readerA });
    await expectProblem(
      await readOnlyApp.request("/draft", {
        method: "PUT",
        headers: { "content-type": "application/json", "If-Match": "null" },
        body: JSON.stringify({ projectId: "p1", draftId: "d1", sources: SAMPLE_SOURCES }),
      }),
      403,
      "PERMISSION_DENIED",
    );
    await expectProblem(
      await readOnlyApp.request("/revisions", {
        method: "POST",
        headers: { "content-type": "application/json", "If-Match": "null" },
        body: JSON.stringify({ projectId: "p1", newRevision: "rev-1", sources: SAMPLE_SOURCES }),
      }),
      403,
      "PERMISSION_DENIED",
    );
    await expectProblem(
      await readOnlyApp.request("/layout", {
        method: "PUT",
        headers: { "content-type": "application/json", "If-Match": "null" },
        body: JSON.stringify({ projectId: "p1", newRevision: "lay-1", positions: { a: { x: 1, y: 2 } } }),
      }),
      403,
      "PERMISSION_DENIED",
    );
  });

  it("denies cross-tenant scope access", async () => {
    const storage = new MemoryStudioStorage();
    await storage.saveDraft({
      actor: writerB,
      scope: { orgId: "org-b", workspaceId: "ws-b", projectId: "p1" },
      draftId: "d1",
      baseRevision: "rev-b",
      sources: SAMPLE_SOURCES,
    });
    const appA = createStudioStorageApp({ storage, resolveActor: () => writerA });
    await expectProblem(
      await appA.request("/draft?orgId=org-b&workspaceId=ws-b&projectId=p1&draftId=d1"),
      403,
      "TENANT_REQUIRED",
    );
    await expectProblem(
      await appA.request("/revisions", {
        method: "POST",
        headers: { "content-type": "application/json", "If-Match": "null" },
        body: JSON.stringify({
          scope: { orgId: "org-a", workspaceId: "ws-other", projectId: "p1" },
          newRevision: "rev-1",
          sources: SAMPLE_SOURCES,
        }),
      }),
      403,
      "TENANT_REQUIRED",
    );
    await expectProblem(
      await appA.request("/layout?orgId=org-a&projectId=p1", {
        method: "PUT",
        headers: { "content-type": "application/json", "If-Match": "null" },
        body: JSON.stringify({
          scope: { orgId: "org-b", workspaceId: "ws-a", projectId: "p1" },
          newRevision: "lay-1",
          positions: {},
        }),
      }),
      403,
      "TENANT_REQUIRED",
    );
  });

  it("enforces 428 precondition, CAS 409, and no-store on draft routes", async () => {
    const storage = new MemoryStudioStorage();
    const app = createStudioStorageApp({ storage, resolveActor: () => writerA });

    await expectProblem(await app.request("/draft?projectId=p1&draftId=d1"), 404, "NOT_FOUND");
    await expectProblem(
      await app.request("/draft", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: "p1", draftId: "d1", sources: SAMPLE_SOURCES }),
      }),
      428,
      "PRECONDITION_REQUIRED",
    );
    await expectProblem(
      await app.request("/draft", {
        method: "PUT",
        headers: { "content-type": "application/json", "If-Match": "*" },
        body: JSON.stringify({ projectId: "p1", draftId: "d1", sources: SAMPLE_SOURCES }),
      }),
      422,
      "VALIDATION_FAILED",
    );
    await expectProblem(
      await app.request("/draft", {
        method: "PUT",
        headers: { "content-type": "application/json", "If-Match": "\"rev-1\"" },
        body: JSON.stringify({ projectId: "p1", draftId: "d1", expectedRevision: "rev-2", sources: SAMPLE_SOURCES }),
      }),
      422,
      "VALIDATION_FAILED",
    );

    const created = await app.request("/draft", {
      method: "PUT",
      headers: { "content-type": "application/json", "If-Match": "\"null\"" },
      body: JSON.stringify({ projectId: "p1", draftId: "d1", baseRevision: "rev-1", sources: SAMPLE_SOURCES }),
    });
    expect(created.status).toBe(200);
    expect(created.headers.get("etag")).toBe("\"rev-1\"");
    expect(created.headers.get("cache-control")).toBe("no-store");

    const fetched = await app.request("/draft?projectId=p1&draftId=d1");
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("etag")).toBe("\"rev-1\"");
    expect(fetched.headers.get("cache-control")).toBe("no-store");

    const stale = await app.request("/draft", {
      method: "PUT",
      headers: { "content-type": "application/json", "If-Match": "\"null\"" },
      body: JSON.stringify({ projectId: "p1", draftId: "d1", sources: SAMPLE_SOURCES }),
    });
    const conflictBody = await expectProblem(stale, 409, "VERSION_CONFLICT");
    expect(conflictBody.expectedRevision).toBeNull();
    expect(conflictBody.currentRevision).toBe("rev-1");
  });

  it("enforces CAS 409, limit validation, and no-store on revision and layout routes", async () => {
    const storage = new MemoryStudioStorage();
    const app = createStudioStorageApp({ storage, resolveActor: () => writerA });

    const r1 = await app.request("/revisions", {
      method: "POST",
      headers: { "content-type": "application/json", "If-Match": "null" },
      body: JSON.stringify({ projectId: "p1", newRevision: "rev-1", sources: SAMPLE_SOURCES, note: "initial" }),
    });
    expect(r1.status).toBe(201);
    expect(r1.headers.get("etag")).toBe("\"rev-1\"");
    expect(r1.headers.get("cache-control")).toBe("no-store");

    const rStale = await app.request("/revisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: "p1", expectedRevision: null, newRevision: "rev-2", sources: SAMPLE_SOURCES }),
    });
    const rConflict = await expectProblem(rStale, 409, "VERSION_CONFLICT");
    expect(rConflict.currentRevision).toBe("rev-1");

    const r2 = await app.request("/revisions", {
      method: "POST",
      headers: { "content-type": "application/json", "If-Match": "\"rev-1\"" },
      body: JSON.stringify({ projectId: "p1", newRevision: "rev-2", sources: SAMPLE_SOURCES }),
    });
    expect(r2.status).toBe(201);
    expect(r2.headers.get("etag")).toBe("\"rev-2\"");

    const listRes = await app.request("/revisions?projectId=p1&limit=1");
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listBody = (await listRes.json()) as { revisions: Array<{ revision: string }> };
    expect(listBody.revisions.map((item) => item.revision)).toEqual(["rev-2"]);
    await expectProblem(await app.request("/revisions?projectId=p1&limit=0"), 422, "VALIDATION_FAILED");

    await expectProblem(await app.request("/layout?projectId=p1"), 404, "NOT_FOUND");
    const l1 = await app.request("/layout", {
      method: "PUT",
      headers: { "content-type": "application/json", "If-Match": "null" },
      body: JSON.stringify({ projectId: "p1", newRevision: "lay-1", positions: { Order: { x: 10, y: 20 } } }),
    });
    expect(l1.status).toBe(200);
    expect(l1.headers.get("etag")).toBe("\"lay-1\"");
    expect(l1.headers.get("cache-control")).toBe("no-store");

    const lStale = await app.request("/layout", {
      method: "PUT",
      headers: { "content-type": "application/json", "If-Match": "null" },
      body: JSON.stringify({ projectId: "p1", newRevision: "lay-2", positions: {} }),
    });
    const lConflict = await expectProblem(lStale, 409, "VERSION_CONFLICT");
    expect(lConflict.currentRevision).toBe("lay-1");

    const lGet = await app.request("/layout?projectId=p1");
    expect(lGet.status).toBe(200);
    expect(lGet.headers.get("etag")).toBe("\"lay-1\"");
    expect(lGet.headers.get("cache-control")).toBe("no-store");
  });

  it("exports pure RFC 9457 helpers with PRECONDITION_REQUIRED title", () => {
    expect(getDefaultTitle(428, "PRECONDITION_REQUIRED")).toBe("Precondition Required");
    const p = createProblemDetails({ status: 428, code: "PRECONDITION_REQUIRED", detail: "If-Match required" });
    expect(p).toMatchObject({
      type: "https://kerangka.dev/errors/PRECONDITION_REQUIRED",
      title: "Precondition Required",
      status: 428,
      code: "PRECONDITION_REQUIRED",
      detail: "If-Match required",
    });
  });
});
