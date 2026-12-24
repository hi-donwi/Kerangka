/**
 * Reusable StorePort Certification Test Kit
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkClaim, WorkFailure } from "../shared-work.js";
import { OutboxMessage, StorePort, TimerEntry, VersionConflictError } from "../store.js";

export interface StoreTestKitOptions {
  cleanup?: (store: StorePort) => Promise<void> | void;
  /** Set when the store was given no model: it cannot know then that a field which holds JSON is a text. */
  withoutModel?: boolean;
}

/** The model of the records the kit writes, for a store that needs one: compile it, and create its tables. */
export const storeTestKitModel = {
  kerangka: "0.1",
  app: "store-test-kit",
  entities: {
    Product: { fields: { id: "string!", name: "string!", price: "int!" } },
    Order: { fields: { id: "string!", number: "string!", tenantId: "string" } },
    Customer: { fields: { id: "string!", name: "string!" } },
    Inventory: { fields: { id: "string!", sku: "string!", qty: "int!" } },
    LogEntry: { fields: { id: "string!", seq: "int!", message: "string!" } },
    Account: { fields: { id: "string!", name: "string!", balance: "int!" } },
  },
};


/** The two tables of shared work, whose claims follow the same rules. */
const sharedWork = {
  messages: {
    add: (store: StorePort, id: string, createdAt?: string) => store.enqueueOutbox({ id, eventType: "E", payload: {}, createdAt }),
    claim: async (store: StorePort, claim: WorkClaim, limit?: number) => store.claimOutbox?.(claim, limit),
    release: async (store: StorePort, id: string, owner: string, failure?: WorkFailure) => store.releaseOutbox?.(id, owner, failure),
    done: (store: StorePort, id: string) => store.markOutboxDispatched(id),
    pending: (store: StorePort) => store.fetchPendingOutbox(),
  },
  timers: {
    add: (store: StorePort, id: string, triggerAt = "2020-01-01T00:00:00.000Z") => store.enqueueTimer({ id, target: "t", triggerAt }),
    claim: async (store: StorePort, claim: WorkClaim, limit?: number) => store.claimDueTimers?.(claim, undefined, limit),
    release: async (store: StorePort, id: string, owner: string, failure?: WorkFailure) => store.releaseTimer?.(id, owner, failure),
    done: (store: StorePort, id: string) => store.markTimerDispatched(id),
    pending: (store: StorePort) => store.fetchDueTimers(),
  },
};

export function createStoreTestKit(
  adapterName: string,
  factory: () => Promise<StorePort> | StorePort,
  options: StoreTestKitOptions = {}
): void {
  describe(`StorePort Certification Test Kit: ${adapterName}`, () => {
    let store: StorePort;

    beforeEach(async () => {
      store = await factory();
    });

    afterEach(async () => {
      if (options.cleanup) {
        await options.cleanup(store);
      }
    });

    // -------------------------------------------------------------------------
    // 1. Basic CRUD
    // -------------------------------------------------------------------------
    it("creates, reads, updates, and deletes records", async () => {
      const created = await store.create("Product", {
        name: "Mechanical Keyboard",
        price: 150,
        version: 1,
      });

      expect(created.id).toBeDefined();
      expect(created.name).toBe("Mechanical Keyboard");

      const fetched = await store.get("Product", created.id as string);
      expect(fetched).toBeDefined();
      expect(fetched?.name).toBe("Mechanical Keyboard");

      const updated = await store.update("Product", created.id as string, {
        price: 175,
      });
      expect(updated.price).toBe(175);

      const deleted = await store.delete("Product", created.id as string);
      expect(deleted).toBe(true);

      const afterDelete = await store.get("Product", created.id as string);
      expect(afterDelete).toBeNull();
      expect(await store.delete("Product", created.id as string)).toBe(false);
    });

    // -------------------------------------------------------------------------
    // 2. Multi-tenancy Scoping
    // -------------------------------------------------------------------------
    it("enforces tenant isolation across get and find operations", async () => {
      const itemT1 = await store.create("Order", { number: "ORD-001" }, { tenantId: "tenant-a" });
      const itemT2 = await store.create("Order", { number: "ORD-002" }, { tenantId: "tenant-b" });

      // get with correct tenant
      const getT1 = await store.get("Order", itemT1.id as string, { tenantId: "tenant-a" });
      expect(getT1).toBeDefined();

      // get with wrong tenant must return null
      const getT1AsT2 = await store.get("Order", itemT1.id as string, { tenantId: "tenant-b" });
      expect(getT1AsT2).toBeNull();

      // find scoped to tenant-a
      const findT1 = await store.find("Order", {}, { tenantId: "tenant-a" });
      expect(findT1.items.some((i) => i.id === itemT1.id)).toBe(true);
      expect(findT1.items.some((i) => i.id === itemT2.id)).toBe(false);
    });

    it("keeps a record written inside a tenant in that tenant, whatever the write says", async () => {
      const created = await store.create("Order", { number: "ORD-003", tenantId: "tenant-b" }, { tenantId: "tenant-a" });
      const id = created.id as string;
      expect(await store.get("Order", id, { tenantId: "tenant-b" })).toBeNull();

      await store.update("Order", id, { number: "ORD-003b", tenantId: "tenant-b" }, { tenantId: "tenant-a" });
      expect(await store.get("Order", id, { tenantId: "tenant-b" })).toBeNull();
      expect((await store.get("Order", id, { tenantId: "tenant-a" }))?.number).toBe("ORD-003b");

      expect(await store.delete("Order", id, { tenantId: "tenant-b" })).toBe(false);
      expect(await store.delete("Order", id, { tenantId: "tenant-b", soft: true })).toBe(false);
      expect(await store.get("Order", id, { tenantId: "tenant-a" })).not.toBeNull();
    });

    // -------------------------------------------------------------------------
    // 3. Soft Delete
    // -------------------------------------------------------------------------
    it("supports soft-deletion and hides soft-deleted records by default", async () => {
      const doc = await store.create("Customer", { name: "Acme Corp" });
      const id = doc.id as string;

      const softDeleted = await store.delete("Customer", id, { soft: true });
      expect(softDeleted).toBe(true);

      // Default find must exclude soft-deleted
      const activeOnly = await store.find("Customer", { name: "Acme Corp" });
      expect(activeOnly.items.some((c) => c.id === id)).toBe(false);

      // find with includeSoftDeleted: true must include it
      const withDeleted = await store.find("Customer", { name: "Acme Corp" }, { includeSoftDeleted: true });
      expect(withDeleted.items.some((c) => c.id === id)).toBe(true);
    });

    // -------------------------------------------------------------------------
    // 4. Optimistic Concurrency Version Conflicts
    // -------------------------------------------------------------------------
    it("enforces optimistic concurrency and rejects version mismatches", async () => {
      const item = await store.create("Inventory", { sku: "SKU-99", qty: 100, version: 1 });
      const id = item.id as string;

      // Update with matching expectedVersion succeeds
      const updated = await store.update("Inventory", id, { qty: 90 }, { expectedVersion: 1 });
      expect(updated.qty).toBe(90);
      expect(updated.version).toBe(2);

      // Update with stale expectedVersion must throw VersionConflictError
      await expect(
        store.update("Inventory", id, { qty: 80 }, { expectedVersion: 1 })
      ).rejects.toThrow(VersionConflictError);
    });

    it("counts versions itself when the whole record is written back", async () => {
      const created = await store.create("Inventory", { sku: "SKU-98", qty: 1 });
      const id = created.id as string;
      const read = (await store.get("Inventory", id)) as Record<string, unknown>;

      await store.update("Inventory", id, { ...read, qty: 2 }, { expectedVersion: read.version as number });
      await expect(
        store.update("Inventory", id, { ...read, qty: 3 }, { expectedVersion: read.version as number })
      ).rejects.toThrow(VersionConflictError);
    });

    it("counts every change, whether or not the one who made it checks", async () => {
      const created = await store.create("Inventory", { sku: "SKU-97", qty: 1 });
      const id = created.id as string;
      const read = (await store.get<Record<string, unknown>>("Inventory", id))!;

      await store.update("Inventory", id, { qty: 2 });
      await expect(
        store.update("Inventory", id, { qty: 3 }, { expectedVersion: read.version as number })
      ).rejects.toThrow(VersionConflictError);
      expect((await store.get<Record<string, unknown>>("Inventory", id))?.qty).toBe(2);
    });

    it("lets one of two changes made on the same reading through", async () => {
      const created = await store.create("Inventory", { sku: "SKU-96", qty: 1 });
      const id = created.id as string;
      const version = (await store.get<Record<string, unknown>>("Inventory", id))?.version as number;

      const results = await Promise.allSettled(
        [10, 20, 30].map((qty) => store.update("Inventory", id, { qty }, { expectedVersion: version }))
      );
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(
        results.filter((result) => result.status === "rejected" && result.reason instanceof VersionConflictError)
      ).toHaveLength(2);
    });

    it("deletes the record the caller read, and not one that changed since", async () => {
      for (const soft of [false, true]) {
        const id = (await store.create("Inventory", { sku: `SKU-95-${soft}`, qty: 1 })).id as string;
        const read = (await store.get<Record<string, unknown>>("Inventory", id))?.version as number;
        const { version } = await store.update<Record<string, unknown>>("Inventory", id, { qty: 2 });

        await expect(store.delete("Inventory", id, { soft, expectedVersion: read })).rejects.toThrow(VersionConflictError);
        expect((await store.get<Record<string, unknown>>("Inventory", id))?.qty).toBe(2);

        expect(await store.delete("Inventory", id, { soft, expectedVersion: version as number })).toBe(true);
        expect(await store.get("Inventory", id)).toBeNull();
      }
      expect(await store.delete("Inventory", "no-such-id", { expectedVersion: 1 })).toBe(false);
    });

    it.skipIf(options.withoutModel ?? false)("gives a text back as the text it was, also when it looks like something else", async () => {
      const texts = ["[1, 2]", "{\"a\": 1}", "null", "", " x "];
      for (const name of texts) {
        const created = await store.create("Customer", { name });
        expect((await store.get<Record<string, unknown>>("Customer", created.id as string))?.name).toBe(name);
      }
    });

    // -------------------------------------------------------------------------
    // 5. Pagination & Total Count
    // -------------------------------------------------------------------------
    it("supports pagination with offset, limit, and total count", async () => {
      for (let i = 1; i <= 5; i++) {
        await store.create("LogEntry", { seq: i, message: `Log #${i}` });
      }

      const page1 = await store.find("LogEntry", {}, { limit: 2, offset: 0, sort: { seq: "asc" } });
      expect(page1.items).toHaveLength(2);
      expect(page1.total).toBe(5);

      const page2 = await store.find("LogEntry", {}, { limit: 2, offset: 2, sort: { seq: "asc" } });
      expect(page2.items).toHaveLength(2);
    });

    it("pages through records that sort the same without a gap or a repeat", async () => {
      for (let i = 0; i < 25; i++) await store.create("LogEntry", { seq: 1, message: `Tied #${i}` });

      for (const sort of [undefined, { seq: "asc" as const }, { seq: "desc" as const }]) {
        const seen: unknown[] = [];
        for (let offset = 0; offset < 25; offset += 4) {
          const page = await store.find<Record<string, unknown>>("LogEntry", { seq: 1 }, { limit: 4, offset, sort });
          expect(page.total).toBe(25);
          seen.push(...page.items.map((item) => item.id));
        }
        expect(seen).toHaveLength(25);
        expect(new Set(seen).size).toBe(25);
      }
    });

    // -------------------------------------------------------------------------
    // 6. Transaction Rollback
    // -------------------------------------------------------------------------
    it("rolls back all changes when a transaction throws", async () => {
      await expect(
        store.transaction(async (tx) => {
          await tx.create("Account", { name: "Checking", balance: 500 });
          throw new Error("Abort transaction");
        })
      ).rejects.toThrow("Abort transaction");

      const check = await store.find("Account", { name: "Checking" });
      expect(check.items).toHaveLength(0);
    });

    /** The names of the accounts a test stored, in order. */
    const accounts = async () =>
      (await store.find<Record<string, unknown>>("Account")).items.map((item) => item.name as string).sort();
    const soon = () => new Promise((resolve) => setTimeout(resolve, 2));

    it("keeps what others store while a transaction is open that rolls back", async () => {
      let opened!: () => void;
      const open = new Promise<void>((resolve) => { opened = resolve; });
      // Waits outside of the transaction, as another request does.
      const other = open.then(() => store.create("Account", { name: "outside", balance: 1 }));
      await expect(
        store.transaction(async (tx) => {
          await tx.create("Account", { name: "inside", balance: 1 });
          opened();
          await soon();
          throw new Error("Abort transaction");
        })
      ).rejects.toThrow("Abort transaction");
      await other;
      expect(await accounts()).toEqual(["outside"]);
    });

    it("runs transactions that start together without mixing them", async () => {
      const names = ["a", "b", "c", "d", "e", "f"];
      const results = await Promise.allSettled(
        names.map((name, index) =>
          store.transaction(async (tx) => {
            await tx.create("Account", { name: `${name}1`, balance: index });
            await soon();
            await tx.create("Account", { name: `${name}2`, balance: index });
            if (index % 2 === 1) throw new Error("Abort transaction");
          })
        )
      );
      expect(results.map((result) => result.status)).toEqual(names.map((_, index) => (index % 2 === 1 ? "rejected" : "fulfilled")));
      expect(await accounts()).toEqual(["a1", "a2", "c1", "c2", "e1", "e2"]);
    });

    it("undoes only the inner transaction when only that one fails", async () => {
      await store.transaction(async (tx) => {
        await tx.create("Account", { name: "outer", balance: 1 });
        await tx
          .transaction(async (inner) => {
            await inner.create("Account", { name: "inner", balance: 1 });
            throw new Error("Abort inner");
          })
          .catch(() => undefined);
        await tx.create("Account", { name: "after", balance: 1 });
      });
      expect(await accounts()).toEqual(["after", "outer"]);
    });

    it("sees its own writes in a transaction, and refuses its store once it is over", async () => {
      let kept: StorePort | undefined;
      await store.transaction(async (tx) => {
        const { id } = await tx.create("Account", { name: "seen", balance: 1 });
        expect((await tx.get<Record<string, unknown>>("Account", id as string))?.name).toBe("seen");
        kept = tx;
      });
      await expect((async () => kept!.create("Account", { name: "late", balance: 1 }))()).rejects.toThrow(/over/);
      expect(await accounts()).toEqual(["seen"]);
    });

    // -------------------------------------------------------------------------
    // 7. Transactional Outbox (ADR-0023 / PLAN.md §8.1)
    // -------------------------------------------------------------------------
    it("enqueues, fetches pending, and marks dispatched outbox messages", async () => {
      const msg: OutboxMessage = {
        id: `outbox-${Date.now()}`,
        eventType: "com.kerangka.billing.InvoicePaid",
        payload: { invoiceId: "inv-01", amount: 500 },
        aggregateId: "inv-01",
        aggregateType: "Invoice",
        tenantId: "tenant-1",
      };

      await store.enqueueOutbox(msg);

      const pending = await store.fetchPendingOutbox(10);
      expect(pending.some((m) => m.id === msg.id)).toBe(true);

      await store.markOutboxDispatched(msg.id);

      const afterDispatch = await store.fetchPendingOutbox(10);
      expect(afterDispatch.some((m) => m.id === msg.id)).toBe(false);
    });

    // -------------------------------------------------------------------------
    // 8. Database Timer Table (ADR-0015 / PLAN.md §8.1)
    // -------------------------------------------------------------------------
    it("enqueues, fetches due timers, and marks dispatched timers", async () => {
      const pastTimer: TimerEntry = {
        id: `timer-past-${Date.now()}`,
        target: "Invoice.escalate",
        payload: { invoiceId: "inv-02" },
        triggerAt: "2020-01-01T00:00:00.000Z",
      };

      const futureTimer: TimerEntry = {
        id: `timer-future-${Date.now()}`,
        target: "Invoice.remind",
        payload: { invoiceId: "inv-03" },
        triggerAt: "2099-01-01T00:00:00.000Z",
      };

      await store.enqueueTimer(pastTimer);
      await store.enqueueTimer(futureTimer);

      const now = "2026-09-28T12:00:00.000Z";
      const due = await store.fetchDueTimers(now, 10);

      expect(due.find((t) => t.id === pastTimer.id)).toMatchObject(pastTimer);
      expect(due.some((t) => t.id === futureTimer.id)).toBe(false);

      // A scheduler that polls asks without a time, and one that cancels asks with a `Date`.
      const dueNow = await store.fetchDueTimers();
      expect(dueNow.some((t) => t.id === pastTimer.id)).toBe(true);
      expect(dueNow.some((t) => t.id === futureTimer.id)).toBe(false);
      const everyTimer = await store.fetchDueTimers(new Date("2100-01-01T00:00:00.000Z"), Number.MAX_SAFE_INTEGER);
      expect(everyTimer.map((t) => t.id)).toEqual(expect.arrayContaining([pastTimer.id, futureTimer.id]));

      await store.markTimerDispatched(pastTimer.id);

      const dueAfter = await store.fetchDueTimers(now, 10);
      expect(dueAfter.some((t) => t.id === pastTimer.id)).toBe(false);
    });

    it("keeps the timer that is there when another has its id, also once it went off", async () => {
      const timer = { id: "t1", target: "first", payload: {}, triggerAt: "2020-01-01T00:00:00.000Z" };
      await store.enqueueTimer(timer);
      await store.enqueueTimer({ ...timer, target: "second" });
      expect(await store.fetchDueTimers()).toMatchObject([{ id: "t1", target: "first" }]);
      await store.markTimerDispatched("t1");
      await store.enqueueTimer({ ...timer, target: "third" });
      expect(await store.fetchDueTimers()).toEqual([]);
    });

    it("lets a timer go off again, unless it was dispatched", async () => {
      if (!store.rescheduleTimer) return;
      await store.enqueueTimer({ id: "t1", target: "t", payload: {}, triggerAt: "2020-01-01T00:00:00.000Z" });
      await store.claimDueTimers?.({ owner: "a", leaseMs: 60_000 });
      await store.rescheduleTimer("t1", "2020-01-02T00:00:00.000Z");
      expect(await store.fetchDueTimers("2020-01-01T12:00:00.000Z")).toEqual([]);
      expect(await store.fetchDueTimers()).toMatchObject([{ id: "t1", triggerAt: "2020-01-02T00:00:00.000Z" }]);
      if (store.claimDueTimers) expect(await store.claimDueTimers({ owner: "b", leaseMs: 60_000 })).toHaveLength(1);

      await store.markTimerDispatched("t1");
      await store.rescheduleTimer("t1", "2020-01-03T00:00:00.000Z");
      expect(await store.fetchDueTimers()).toEqual([]);
    });

    it("does what waits for a transaction once it is committed, and not when it is undone", async () => {
      if (!store.afterCommit) return;
      const log: string[] = [];
      const say = (text: string) => async () => void log.push(text);
      await store.afterCommit(say("outside"));
      await store.transaction(async (tx) => {
        await store.afterCommit!(say("outer"));
        await tx.transaction(async (inner) => {
          await inner.afterCommit!(say("nested"));
          log.push("in");
        });
        await tx.transaction(async (inner) => {
          await inner.afterCommit!(say("nested and undone"));
          throw new Error("Abort transaction");
        }).catch(() => undefined);
        log.push("still in");
      });
      await store.transaction(async () => {
        await store.afterCommit!(say("undone"));
        throw new Error("Abort transaction");
      }).catch(() => undefined);
      expect(log).toEqual(["outside", "in", "still in", "outer", "nested"]);
    });

    // -------------------------------------------------------------------------
    // 9. Work that several servers share (ADR-0059). A store without claims skips these.
    // -------------------------------------------------------------------------
    for (const [what, work] of Object.entries(sharedWork)) {
      describe(`claims ${what}`, () => {
        const claim = (owner: string, leaseMs = 60_000, limit?: number) => work.claim(store, { owner, leaseMs }, limit);

        it("gives each to one owner, oldest first", async () => {
          for (const n of [3, 1, 2, 5, 4]) await work.add(store, `w${n}`, `2020-01-0${n}T00:00:00.000Z`);
          const first = await claim("a", 60_000, 2);
          if (!first) return;
          expect(first.map((w) => w.id)).toEqual(["w1", "w2"]);
          const rest = await Promise.all(["a", "b", "c"].map((owner) => claim(owner)));
          expect(rest.flat().map((w) => w!.id).sort()).toEqual(["w3", "w4", "w5"]);
          expect(await claim("d")).toEqual([]);
          expect(await work.pending(store)).toHaveLength(5);
        });

        it("frees what an owner did not finish in time, and not what it finished", async () => {
          for (const id of ["done", "lost"]) await work.add(store, id);
          if (!(await claim("a", 20))) return;
          await work.done(store, "done");
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect((await claim("b"))!.map((w) => w.id)).toEqual(["lost"]);
          // The first owner is late, and what it says about the work no longer counts.
          await work.release(store, "lost", "a");
          expect(await claim("c")).toEqual([]);
        });

        it("takes work back, at once or later, and counts what failed", async () => {
          await work.add(store, "w");
          if (!(await claim("a"))) return;
          await work.release(store, "w", "a");
          const [again] = (await claim("b"))!;
          expect(again!.attempts).toBeUndefined();

          await work.release(store, "w", "b", { error: "no answer", retryInMs: 0 });
          expect((await claim("a"))![0]).toMatchObject({ id: "w", attempts: 1, lastError: "no answer" });
          await work.release(store, "w", "a", { error: "still none", retryInMs: 60_000 });
          expect(await claim("a")).toEqual([]);
          expect((await work.pending(store))[0]).toMatchObject({ attempts: 2, lastError: "still none" });
        });

        it("undoes a claim with its transaction", async () => {
          await work.add(store, "w");
          let taken: unknown;
          await store.transaction(async (tx) => {
            taken = await work.claim(tx, { owner: "a", leaseMs: 60_000 });
            throw new Error("Abort transaction");
          }).catch(() => undefined);
          if (!taken) return;
          expect(taken).toHaveLength(1);
          expect(await claim("b")).toHaveLength(1);
        });
      });
    }

    it("stores a message as claimed, and any payload as it is", async () => {
      const payloads: unknown[] = [{ a: [1, null] }, "hello", "", "12", "null", 0, false, null, ["x"]];
      for (const [index, payload] of payloads.entries()) {
        await store.enqueueOutbox({ id: `m${index}`, eventType: "E", payload }, { owner: "a", leaseMs: 60_000 });
      }
      const pending = await store.fetchPendingOutbox();
      expect(payloads.map((_, index) => pending.find((m) => m.id === `m${index}`)?.payload)).toEqual(payloads);
      if (!store.claimOutbox) return;
      expect(await store.claimOutbox({ owner: "b", leaseMs: 1000 })).toEqual([]);
    });
  });
}
