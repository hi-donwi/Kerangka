/**
 * Acceptance U42, the parts an adapter can prove: a missing secret or binding is refused before
 * any service is used, the previous and the new Worker version share the outbox table, and a
 * migration that stopped part way, or ran twice at once, completes.
 */

import { describe, expect, it, vi } from "vitest";
import { assertCloudflareBindings, CloudflareBindingError, D1Store, type BindingKind } from "../src/index.js";
import { insertOutboxStatement } from "../src/shared-tables.js";
import { FakeD1Database } from "./fake-d1.js";

const required: Record<string, BindingKind> = {
  DB: "d1",
  FILES: "r2",
  EVENTS: "queue",
  RUNS: "workflow",
  SESSION_KEY: "secret",
};
const method = () => undefined;
const env = {
  DB: { prepare: method, batch: method },
  FILES: { put: method, get: method, delete: method },
  EVENTS: { send: method },
  RUNS: { create: method, get: method },
  SESSION_KEY: "test-value",
};

describe("assertCloudflareBindings", () => {
  it("accepts a complete environment", () => {
    expect(() => assertCloudflareBindings(env, required)).not.toThrow();
  });

  it("names every missing binding and never a secret value", () => {
    const broken = { ...env, SESSION_KEY: "  ", EVENTS: {}, FILES: "hunter2" };
    let error: unknown;
    try {
      assertCloudflareBindings(broken, required);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(CloudflareBindingError);
    expect((error as CloudflareBindingError).missing).toEqual(["FILES (r2)", "EVENTS (queue)", "SESSION_KEY (secret)"]);
    expect((error as Error).message).not.toContain("hunter2");
  });
});

/** The outbox as the previous release made it: claim columns, no redrives and no receipts. */
function previousRelease(): FakeD1Database {
  const d1 = new FakeD1Database();
  d1.db.exec(`CREATE TABLE "_outbox" (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, payload TEXT NOT NULL,
    aggregate_id TEXT, aggregate_type TEXT, tenant_id TEXT, created_at TEXT NOT NULL, dispatched_at TEXT,
    claimed_by TEXT, claimed_until TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`);
  return d1;
}

const event = (id: string) => ({ id, eventType: "order.placed", payload: {}, createdAt: "2026-12-30T00:00:00.000Z" });

describe("upgrade of the internal tables", () => {
  it("lets the previous and the new version write and read during a rollout", async () => {
    const d1 = previousRelease();
    const store = new D1Store({ d1 });
    await store.enqueueOutbox(event("new"));
    // The previous version names its columns, so the added one takes its default.
    const old = insertOutboxStatement(event("old"));
    await d1.prepare(old.sql).bind(...old.params).run();
    expect((await store.fetchPendingOutbox()).map((message) => message.id).sort()).toEqual(["new", "old"]);
  });

  it("completes a migration that failed part way", async () => {
    const d1 = previousRelease();
    const prepare = d1.prepare.bind(d1);
    const spy = vi.spyOn(d1, "prepare").mockImplementation((sql) => {
      if (sql.includes(`ADD COLUMN "redrives"`)) throw new Error("migration stopped");
      return prepare(sql);
    });
    const store = new D1Store({ d1 });
    await expect(store.enqueueOutbox(event("a"))).rejects.toThrow("migration stopped");
    spy.mockRestore();
    await store.enqueueOutbox(event("a"));
    expect(await store.fetchPendingOutbox()).toHaveLength(1);
  });

  it("completes when two Workers migrate at the same time", async () => {
    const d1 = previousRelease();
    const both = [new D1Store({ d1 }), new D1Store({ d1 })];
    await Promise.all(both.map((store, index) => store.enqueueOutbox(event(`evt-${index}`))));
    expect(await both[0]!.fetchPendingOutbox()).toHaveLength(2);
  });
});
