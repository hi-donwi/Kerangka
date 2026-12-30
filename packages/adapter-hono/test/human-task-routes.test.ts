/** M2-K07, U10/U38/U63. The adapter owns neither identity nor row authorization. */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { D1HumanTaskStore } from "@kerangka/adapter-d1";
import { MemoryHumanTaskStore, type ActorContext, type HumanTaskPort } from "@kerangka/ports";
import { FakeD1Database } from "../../adapter-d1/test/fake-d1.js";
import { createHumanTaskApp, type HumanTaskAppOptions } from "../src/index.js";

const reviewer: ActorContext = {
  actorKind: "workforce", principalId: "reviewer", orgId: "org", workspaceId: "space",
  portalTenantId: null, portalAppId: null, linkedPartyId: null,
  roles: ["reviewer"], unitIds: ["one"], policyVersion: "p1", permissions: ["tasks:read", "tasks:write"],
};
const scope = { orgId: reviewer.orgId, workspaceId: reviewer.workspaceId };
const base = "/api/v1/workflow/human-tasks";
const path = base + "/task-1";
const initial = '"g2-v1"';
const claimed = '"g2-v2"';

async function fixture(options: Partial<HumanTaskAppOptions> = {}) {
  const storage = options.storage ?? new MemoryHumanTaskStore();
  const item = { actor: reviewer, scope, id: "task-1", subjectRef: "private-subject", formKind: "F01", generation: 2 };
  await storage.create({ ...item, receiptRef: "private-receipt", reason: "private-reason" });
  const app = new Hono().route(base, createHumanTaskApp({
    storage, resolveActor: () => reviewer, authorize: ({ task }) => task.formKind === "F01", ...options,
  }));
  return { app, storage };
}

function post(etag = initial, body: unknown = {}, key?: string): RequestInit {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (etag) headers.set("If-Match", etag);
  if (key) headers.set("Idempotency-Key", key);
  return { method: "POST", headers, body: JSON.stringify(body) };
}

async function denied(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  const body = await res.json();
  expect(body).toMatchObject({ status, code, traceId: expect.any(String), instance: expect.any(String) });
  expect(JSON.stringify(body)).not.toContain("private-");
}

async function expectState(res: Response, status: string, etag: string) {
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("ETag")).toBe(etag);
  const body = await res.json();
  expect(body).toMatchObject({ task: { id: "task-1", generation: 2, status } });
  expect(JSON.stringify(body)).not.toContain("private-");
}

describe("Human task HTTP boundaries", () => {
  it("denies missing or failed authentication before trusting headers or bodies", async () => {
    const { app } = await fixture({ resolveActor: () => null });
    const spoof = { headers: { "X-Actor-Id": "owner", "X-Org-Id": "org", "X-Workspace-Id": "space" } };
    await denied(await app.request(path, spoof), 401, "PERMISSION_DENIED");
    const failed = await fixture({ resolveActor: () => { throw new Error("private-provider"); } });
    await denied(await failed.app.request(path), 403, "PERMISSION_DENIED");
  });

  it.each(["portal_user", "service", "agent", "anonymous"] as const)("rejects %s actors", async (actorKind) => {
    const { app } = await fixture({ resolveActor: () => ({ ...reviewer, actorKind }) });
    await denied(await app.request(path), 403, "PERMISSION_DENIED");
    await denied(await app.request(path + "/claims", post()), 403, "PERMISSION_DENIED");
  });

  it("enforces current grants, row policy and scope on every request", async () => {
    let actor = reviewer;
    const { app } = await fixture({ resolveActor: () => actor, authorize: ({ actor }) => actor.unitIds.includes("one") });
    for (const override of [{ orgId: "other" }, { workspaceId: "other" }, { unitIds: [] }]) {
      actor = { ...reviewer, ...override };
      await denied(await app.request(path), 404, "NOT_FOUND");
      await denied(await app.request(path + "/claims", post()), 404, "NOT_FOUND");
    }
    actor = { ...reviewer, permissions: ["tasks:read"] };
    await expectState(await app.request(path), "open", initial);
    await denied(await app.request(path + "/claims", post()), 403, "PERMISSION_DENIED");
    actor = { ...reviewer, permissions: ["tasks:write"] };
    await denied(await app.request(path), 403, "PERMISSION_DENIED");
    actor = { ...reviewer, workspaceId: "" };
    await denied(await app.request(path), 403, "TENANT_REQUIRED");
  });

  it("rejects injected scope, actor and revision fields, invalid JSON and oversized bodies", async () => {
    const { app } = await fixture();
    const claims = path + "/claims";
    await denied(await app.request(path + "?orgId=other"), 403, "TENANT_REQUIRED");
    for (const body of [{ orgId: "other" }, { actor: reviewer }, { expectedVersion: 2 }, { assigneeId: "other" }]) {
      await denied(await app.request(claims, post(initial, body)), 422, "VALIDATION_FAILED");
    }
    await denied(await app.request(claims, { ...post(), body: "{" }), 400, "INVALID_JSON");
    await denied(await app.request(claims, { ...post(), body: "x".repeat(1024 * 1024 + 1) }), 413, "PAYLOAD_TOO_LARGE");
    await denied(await app.request(claims, post("")), 428, "PRECONDITION_REQUIRED");
    for (const tag of ["*", 'W/"g2-v1"', "g2-v1", '"g0-v1"', '"g2-v9007199254740992"', '"g2-v1", "g2-v2"']) {
      await denied(await app.request(claims, post(tag)), 422, "VALIDATION_FAILED");
    }
    await expectState(await app.request(path), "open", initial);
  });

  it("requires explicit read and command authorization and sanitizes failures", async () => {
    const incomplete = { storage: new MemoryHumanTaskStore(), resolveActor: () => reviewer };
    expect(() => createHumanTaskApp(incomplete as unknown as HumanTaskAppOptions)).toThrow(/authorize/);
    const { app } = await fixture({ authorize: ({ command }) => command.action === "read" });
    await denied(await app.request(path + "/claims", post()), 403, "PERMISSION_DENIED");
    const broken = await fixture({ authorize: () => { throw new Error("private-policy"); } });
    await denied(await broken.app.request(path), 500, "INTERNAL_ERROR");
  });
});

async function lifecycle(storage: HumanTaskPort) {
  let actor = reviewer;
  const { app } = await fixture({ storage, resolveActor: () => actor });
  const claims = path + "/claims";
  const decisions = path + "/decisions";
  const approve = post(claimed, { decision: "approved", reason: "private-review" });
  await expectState(await app.request(path), "open", initial);
  await denied(await app.request(claims, post('"g1-v1"')), 409, "VERSION_CONFLICT");
  const results = await Promise.all([app.request(claims, post()), app.request(claims, post())]);
  expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
  await expectState(await app.request(path), "claimed", claimed);
  actor = { ...reviewer, principalId: "another" };
  await denied(await app.request(decisions, approve), 403, "PERMISSION_DENIED");
  await denied(await app.request(path + "/releases", post(claimed)), 403, "PERMISSION_DENIED");
  actor = reviewer;
  await denied(await app.request(decisions, post(initial, { decision: "approved" })), 409, "VERSION_CONFLICT");
  await denied(await app.request(decisions, post(claimed, { decision: 1 })), 422, "VALIDATION_FAILED");
  await expectState(await app.request(decisions, approve), "decided", '"g2-v3"');
  await denied(await app.request(decisions, approve), 409, "VERSION_CONFLICT");
  const task = await storage.get({ actor, scope, taskId: "task-1" });
  expect(task).toMatchObject({ version: 3, decision: "approved", reason: "private-review", receiptRef: "private-receipt" });
}

describe("Human task HTTP transitions", () => {
  it("performs versioned operations in memory", () => lifecycle(new MemoryHumanTaskStore()));
  it("performs the same operations through the D1 adapter", async () => {
    const db = new FakeD1Database();
    try { await lifecycle(new D1HumanTaskStore(db)); } finally { db.close(); }
  });

  it("replays the same result only under current authorization", async () => {
    let permitted = true;
    const { app } = await fixture({ authorize: () => permitted });
    const claims = path + "/claims";
    const retry = post(initial, {}, "key");
    await expectState(await app.request(claims, retry), "claimed", claimed);
    const replay = await app.request(claims, retry);
    await expectState(replay, "claimed", claimed);
    expect(replay.headers.get("X-Idempotent-Replayed")).toBe("true");
    await denied(await app.request(claims, post(claimed, {}, "key")), 422, "IDEMPOTENCY_CONFLICT");
    permitted = false;
    await denied(await app.request(claims, retry), 404, "NOT_FOUND");
  });

  it("authorizes escalation targets and decision values through host policy", async () => {
    const { app } = await fixture({ authorize: ({ command }) => {
      if (command.action === "escalate") return command.escalatedTo === "manager";
      if (command.action === "decide") return command.decision === "rejected";
      return true;
    } });
    const escalations = path + "/escalations";
    await expectState(await app.request(path + "/claims", post()), "claimed", claimed);
    await expectState(await app.request(path + "/releases", post(claimed)), "open", '"g2-v3"');
    await denied(await app.request(escalations, post('"g2-v3"', { escalatedTo: "outsider" })), 403, "PERMISSION_DENIED");
    await expectState(await app.request(escalations, post('"g2-v3"', { escalatedTo: "manager" })), "escalated", '"g2-v4"');
    await denied(await app.request(path + "/decisions", post('"g2-v4"', { decision: "accepted" })), 403, "PERMISSION_DENIED");
    await expectState(await app.request(path + "/decisions", post('"g2-v4"', { decision: "rejected" })), "decided", '"g2-v5"');
  });
});
