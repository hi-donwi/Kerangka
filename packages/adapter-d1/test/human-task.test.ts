/**
 * Focused tests for D1HumanTaskStore atomic CAS batches (M2-K07).
 * Acceptance: U10/U38/U63.
 */

import { describe, expect, it } from "vitest";
import {
  HUMAN_TASK_ADMIN_PERMISSION,
  HumanTaskConflictError,
  mapF01OpenSubmissionToTask,
  type ActorContext,
  type HumanTaskScope,
} from "@kerangka/ports";
import { D1HumanTaskStore } from "../src/index.js";
import { FakeD1Database } from "./fake-d1.js";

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

describe("D1HumanTaskStore (M2-K07)", () => {
  it("allows exactly one concurrent claim per generation via atomic D1 batch CAS", async () => {
    const db = new FakeD1Database();
    const store = new D1HumanTaskStore(db);
    const a = staff({ principalId: "staff-a" });
    const b = staff({ principalId: "staff-b" });

    await store.create({
      actor: a,
      scope: scopeA,
      id: "task-race",
      formKind: "F01",
      subjectRef: "sub-race",
      receiptRef: "rcpt-race",
      dueAt: "2027-01-02T00:00:00.000Z",
    });

    const [r1, r2] = await Promise.all([
      store.claim({ actor: a, scope: scopeA, taskId: "task-race", expectedGeneration: 1, expectedVersion: 1 }),
      store.claim({ actor: b, scope: scopeA, taskId: "task-race", expectedGeneration: 1, expectedVersion: 1 }),
    ]);
    const winners = [r1, r2].filter((item) => item.status === "updated");
    const conflicts = [r1, r2].filter((item) => item.status === "conflict");
    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ status: "conflict", code: "VERSION_CONFLICT", currentVersion: 2, currentGeneration: 1 });

    // Confirm only the winning claim is persisted.
    const persisted = await store.get({ actor: a, scope: scopeA, taskId: "task-race" });
    expect(persisted?.version).toBe(2);
    expect(persisted?.status).toBe("claimed");
    expect(persisted?.assigneeId).toBe(winners[0]?.status === "updated" ? winners[0].task.assigneeId : null);
    db.close();
  });

  it("rolls back atomically on stale version, stale generation, and invalid transition", async () => {
    const db = new FakeD1Database();
    const store = new D1HumanTaskStore(db);
    const a = staff({ principalId: "staff-a" });
    const b = staff({ principalId: "staff-b" });
    const admin = staff({ principalId: "admin-1", permissions: [HUMAN_TASK_ADMIN_PERMISSION] });

    await store.create({ actor: a, scope: scopeA, id: "task-life", formKind: "F03", subjectRef: "sub-3", receiptRef: "rcpt-3" });
    await store.claim({ actor: a, scope: scopeA, taskId: "task-life", expectedGeneration: 1, expectedVersion: 1 });

    // Simulate generation advance (e.g. reopened cycle); old generation 1 must never reactivate.
    db.db.prepare('UPDATE "_human_tasks" SET generation = 2, version = 3, status = \'open\', assignee_id = NULL WHERE id = ?').run("task-life");
    const staleGen = await store.claim({ actor: b, scope: scopeA, taskId: "task-life", expectedGeneration: 1, expectedVersion: 2 });
    expect(staleGen).toMatchObject({ status: "conflict", code: "VERSION_CONFLICT", currentGeneration: 2, currentVersion: 3 });

    const claimed = await store.claim({ actor: a, scope: scopeA, taskId: "task-life", expectedGeneration: 2, expectedVersion: 3 });
    expect(claimed).toMatchObject({ status: "updated", task: { version: 4, generation: 2, status: "claimed" } });

    await expect(store.release({ actor: b, scope: scopeA, taskId: "task-life", expectedGeneration: 2, expectedVersion: 4 })).rejects.toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" })
    );
    const released = await store.release({ actor: admin, scope: scopeA, taskId: "task-life", expectedGeneration: 2, expectedVersion: 4 });
    expect(released).toMatchObject({ status: "updated", task: { version: 5, status: "open", assigneeId: null } });

    const escalated = await store.escalate({
      actor: a,
      scope: scopeA,
      taskId: "task-life",
      expectedGeneration: 2,
      expectedVersion: 5,
      escalatedTo: "manager-1",
      reason: "Needs override",
    });
    expect(escalated).toMatchObject({ status: "updated", task: { version: 6, status: "escalated", escalatedTo: "manager-1", reason: "Needs override" } });

    const decided = await store.decide({
      actor: b,
      scope: scopeA,
      taskId: "task-life",
      expectedGeneration: 2,
      expectedVersion: 6,
      decision: "rejected",
    });
    expect(decided).toMatchObject({ status: "updated", task: { version: 7, status: "decided", decision: "rejected", reason: "Needs override", receiptRef: "rcpt-3" } });

    // Escalate after decided must fail and leave the decided row untouched.
    const invalidEsc = await store.escalate({
      actor: a,
      scope: scopeA,
      taskId: "task-life",
      expectedGeneration: 2,
      expectedVersion: 7,
      escalatedTo: "manager-2",
    });
    expect(invalidEsc).toMatchObject({ status: "conflict", code: "VERSION_CONFLICT", currentVersion: 7 });
    const afterRollback = await store.get({ actor: a, scope: scopeA, taskId: "task-life" });
    expect(afterRollback).toMatchObject({ version: 7, status: "decided", escalatedTo: "manager-1" });
    db.close();
  });

  it("isolates tenants, rejects non-workforce actors, orders by dueAt, and matches F01 migration shape", async () => {
    const db = new FakeD1Database();
    const store = new D1HumanTaskStore(db);
    const a = staff();
    const other = staff({ orgId: "org-beta" });
    const portal = staff({ actorKind: "portal_user", portalAppId: "app-1" });

    const migrated = mapF01OpenSubmissionToTask({
      submissionId: "sub-mig",
      orgId: "org-alpha",
      workspaceId: "ws-1",
      dueAt: "2027-02-01T00:00:00.000Z",
      receiptRef: "rcpt-mig",
      createdAt: "2026-12-29T00:00:00.000Z",
      reason: "Legacy queue item",
    });
    await store.create({
      actor: a,
      scope: scopeA,
      id: migrated.id,
      formKind: migrated.formKind,
      subjectRef: migrated.subjectRef,
      dueAt: migrated.dueAt,
      receiptRef: migrated.receiptRef,
      reason: migrated.reason,
    });
    await store.create({ actor: a, scope: scopeA, id: "no-due", formKind: "F01", subjectRef: "s-none" });
    await store.create({ actor: a, scope: scopeA, id: "soon", formKind: "F01", subjectRef: "s-soon", dueAt: "2027-01-01T00:00:00.000Z" });
    await store.create({ actor: other, scope: scopeB, id: migrated.id, formKind: "F01", subjectRef: "other-sub" });

    const listA = await store.list({ actor: a, scope: scopeA });
    expect(listA.map((t) => t.id)).toEqual(["soon", migrated.id, "no-due"]);
    expect(await store.list({ actor: other, scope: scopeB })).toHaveLength(1);

    await expect(store.create({ actor: a, scope: scopeA, id: "soon", formKind: "F01", subjectRef: "dup" })).rejects.toThrow(HumanTaskConflictError);
    await expect(store.get({ actor: portal, scope: scopeA, taskId: "soon" })).rejects.toThrowError(expect.objectContaining({ code: "PERMISSION_DENIED" }));
    await expect(store.list({ actor: a, scope: scopeB })).rejects.toThrowError(expect.objectContaining({ code: "TENANT_REQUIRED" }));
    db.close();
  });
});
