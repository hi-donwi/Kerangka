/**
 * Focused tests for HumanTask contract, F01 migration helper, and MemoryHumanTaskStore (M2-K07).
 * Acceptance: U10/U38/U63.
 */

import { describe, expect, it } from "vitest";
import {
  ActorContextError,
  HUMAN_TASK_ADMIN_PERMISSION,
  HumanTaskConflictError,
  MemoryHumanTaskStore,
  mapF01OpenSubmissionToTask,
  type ActorContext,
  type HumanTaskScope,
} from "../src/index.js";

const scopeA: HumanTaskScope = { orgId: "org-alpha", workspaceId: "ws-1" };
const scopeB: HumanTaskScope = { orgId: "org-beta", workspaceId: "ws-1" };

function staff(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorKind: "workforce",
    principalId: "staff-a",
    orgId: "org-alpha",
    workspaceId: "ws-1",
    portalTenantId: null,
    portalAppId: null,
    linkedPartyId: null,
    roles: ["reviewer"],
    unitIds: [],
    policyVersion: "2026-12-30",
    permissions: ["tasks:read", "tasks:write"],
    ...overrides,
  };
}

describe("MemoryHumanTaskStore & F01 mapper (M2-K07)", () => {
  it("enforces single claim per generation and rejects stale version/generation with VERSION_CONFLICT", async () => {
    const store = new MemoryHumanTaskStore();
    const a = staff({ principalId: "staff-a" });
    const b = staff({ principalId: "staff-b" });

    const created = await store.create({
      actor: a,
      scope: scopeA,
      id: "task-1",
      formKind: "F01",
      subjectRef: "sub-1",
      generation: 2,
      receiptRef: "rcpt-1",
      dueAt: "2027-01-05T12:00:00.000Z",
    });
    expect(created.version).toBe(1);
    expect(created.generation).toBe(2);

    const [c1, c2] = await Promise.all([
      store.claim({ actor: a, scope: scopeA, taskId: "task-1", expectedGeneration: 2, expectedVersion: 1 }),
      store.claim({ actor: b, scope: scopeA, taskId: "task-1", expectedGeneration: 2, expectedVersion: 1 }),
    ]);
    const won = [c1, c2].filter((r) => r.status === "updated");
    const lost = [c1, c2].filter((r) => r.status === "conflict");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ status: "conflict", code: "VERSION_CONFLICT", currentVersion: 2, currentGeneration: 2 });

    // Stale generation 1 must never reactivate or modify generation 2.
    const staleGen = await store.claim({ actor: b, scope: scopeA, taskId: "task-1", expectedGeneration: 1, expectedVersion: 2 });
    expect(staleGen).toMatchObject({ status: "conflict", code: "VERSION_CONFLICT", currentGeneration: 2, currentVersion: 2 });
  });

  it("supports release, escalate, and decide while enforcing assignee/admin and preserving receipt", async () => {
    const store = new MemoryHumanTaskStore();
    const a = staff({ principalId: "staff-a" });
    const b = staff({ principalId: "staff-b" });
    const admin = staff({ principalId: "admin-1", permissions: [HUMAN_TASK_ADMIN_PERMISSION] });

    await store.create({ actor: a, scope: scopeA, id: "t-2", formKind: "F02", subjectRef: "sub-2", receiptRef: "rcpt-2" });
    const claimed = await store.claim({ actor: a, scope: scopeA, taskId: "t-2", expectedGeneration: 1, expectedVersion: 1 });
    expect(claimed.status).toBe("updated");

    await expect(store.release({ actor: b, scope: scopeA, taskId: "t-2", expectedGeneration: 1, expectedVersion: 2 })).rejects.toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" })
    );
    await expect(store.decide({ actor: b, scope: scopeA, taskId: "t-2", expectedGeneration: 1, expectedVersion: 2, decision: "approved" })).rejects.toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" })
    );

    const released = await store.release({ actor: admin, scope: scopeA, taskId: "t-2", expectedGeneration: 1, expectedVersion: 2 });
    expect(released).toMatchObject({ status: "updated", task: { status: "open", assigneeId: null, version: 3 } });

    const escalated = await store.escalate({
      actor: a,
      scope: scopeA,
      taskId: "t-2",
      expectedGeneration: 1,
      expectedVersion: 3,
      escalatedTo: "lead-1",
      reason: "SLA risk",
    });
    expect(escalated).toMatchObject({ status: "updated", task: { status: "escalated", escalatedTo: "lead-1", reason: "SLA risk", version: 4 } });

    const decided = await store.decide({
      actor: b,
      scope: scopeA,
      taskId: "t-2",
      expectedGeneration: 1,
      expectedVersion: 4,
      decision: "approved",
    });
    expect(decided).toMatchObject({
      status: "updated",
      task: { status: "decided", decision: "approved", reason: "SLA risk", receiptRef: "rcpt-2", version: 5 },
    });
  });

  it("denies portal/anonymous and cross-tenant actors and prevents duplicate create", async () => {
    const store = new MemoryHumanTaskStore();
    const a = staff();
    const bTenant = staff({ orgId: "org-beta" });
    const portal = staff({ actorKind: "portal_user", portalAppId: "app-1" });
    const anon = staff({ actorKind: "anonymous", principalId: "anon", portalAppId: "app-1" });

    await store.create({ actor: a, scope: scopeA, id: "dup", formKind: "F01", subjectRef: "sub-1" });
    await expect(store.create({ actor: a, scope: scopeA, id: "dup", formKind: "F01", subjectRef: "sub-1" })).rejects.toThrow(HumanTaskConflictError);
    await expect(store.get({ actor: portal, scope: scopeA, taskId: "dup" })).rejects.toThrow(ActorContextError);
    await expect(store.list({ actor: anon, scope: scopeA })).rejects.toThrowError(expect.objectContaining({ code: "PERMISSION_DENIED" }));
    await expect(store.get({ actor: a, scope: scopeB, taskId: "dup" })).rejects.toThrowError(expect.objectContaining({ code: "TENANT_REQUIRED" }));

    expect(await store.get({ actor: bTenant, scope: scopeB, taskId: "dup" })).toBeNull();
  });

  it("maps open F01 submissions while preserving receipt, due date, and history note", () => {
    const open = mapF01OpenSubmissionToTask({
      submissionId: "f01-99",
      orgId: "org-alpha",
      workspaceId: "ws-1",
      dueAt: "2027-01-10T00:00:00.000Z",
      receiptRef: "rcpt-f01-99",
      createdAt: "2026-12-28T08:00:00.000Z",
      reason: "Awaiting supervisor review",
    });
    expect(open).toMatchObject({
      id: "task:f01:f01-99",
      formKind: "F01",
      subjectRef: "f01-99",
      generation: 1,
      version: 1,
      status: "open",
      assigneeId: null,
      dueAt: "2027-01-10T00:00:00.000Z",
      receiptRef: "rcpt-f01-99",
      reason: "Awaiting supervisor review",
    });

    const claimed = mapF01OpenSubmissionToTask({
      submissionId: "f01-100",
      orgId: "org-alpha",
      workspaceId: "ws-1",
      dueAt: null,
      receiptRef: "rcpt-f01-100",
      createdAt: "2026-12-29T08:00:00.000Z",
      assigneeId: "staff-a",
      generation: 3,
    });
    expect(claimed.status).toBe("claimed");
    expect(claimed.generation).toBe(3);
  });
});
