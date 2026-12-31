/**
 * D1 adapter behavior beyond the shared store kit: references, unique fields, the guard that
 * rolls a batch back when a condition no longer holds, and the two layouts.
 * Acceptance: U36 (guarded batch), U45 (adapter parity).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { execSqlScript, splitSqlStatements } from "../src/ddl.js";
import { OutboxMessage, ReferenceConstraintError, UniqueConstraintError, VersionConflictError, type StorePort } from "@kerangka/ports";
import { D1Store, type D1StoreOptions } from "../src/index.js";
import { FakeD1Database } from "./fake-d1.js";

const examplesDir = resolve(__dirname, "../../../examples");
const invoicing = readFileSync(resolve(examplesDir, "invoicing.kerangka.json"), "utf8");

const layouts: Array<{ name: string; options: (d1: FakeD1Database, kir: ReturnType<typeof compile>) => D1StoreOptions }> = [
  { name: "tables", options: (d1, kir) => ({ d1, kir }) },
  { name: "json", options: (d1, kir) => ({ d1, kir, layout: "json" }) },
];

async function storeWith(kir: ReturnType<typeof compile>, layout: "tables" | "json"): Promise<D1Store> {
  const store = new D1Store({ d1: new FakeD1Database(), kir, layout });
  await store.initSchema();
  return store;
}

function uniqueModel() {
  return compile({
    kerangka: "0.1",
    app: "unique-keys",
    entities: {
      Contact: { fields: { code: "string! unique", email: "string unique", contactName: "string unique" } },
      Note: { fields: { id: "string!", title: "string unique" } },
    },
  } as never);
}

async function refusal(run: () => Promise<unknown>): Promise<UniqueConstraintError> {
  const err = await run().catch((error: unknown) => error);
  expect(err).toBeInstanceOf(UniqueConstraintError);
  return err as UniqueConstraintError;
}

describe.each(layouts)("D1 adapter ($name): references", ({ name, options }) => {
  async function storeWithCustomer(): Promise<D1Store> {
    const kir = compile(invoicing);
    const store = new D1Store(options(new FakeD1Database(), kir));
    await store.initSchema();
    await store.create("Customer", { id: "cust-1", name: "Acme", email: "billing@acme.example" });
    return store;
  }
  const invoice = (customer: string) => ({ number: "INV-1", customer, dueDate: "2026-02-01" });

  it("refuses a create that points at nothing with a missing-target error", async () => {
    const store = await storeWithCustomer();
    const err = await store.create("Invoice", invoice("cust-nope")).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ReferenceConstraintError);
    expect((err as ReferenceConstraintError).kind).toBe("missing-target");
    expect((err as ReferenceConstraintError).entityName).toBe("Invoice");
    expect((err as ReferenceConstraintError).recordId).toBe("INV-1");
    expect(await store.get("Invoice", "INV-1")).toBeNull();
  });

  it("refuses an update that points at nothing, and keeps the old value", async () => {
    const store = await storeWithCustomer();
    await store.create("Invoice", invoice("cust-1"));
    const err = await store.update("Invoice", "INV-1", { customer: "cust-nope" }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ReferenceConstraintError);
    expect((err as ReferenceConstraintError).kind).toBe("missing-target");
    expect((await store.get<Record<string, unknown>>("Invoice", "INV-1"))?.customer).toBe("cust-1");
  });

  it("refuses a delete of a record that is still referenced with an in-use error", async () => {
    const store = await storeWithCustomer();
    await store.create("Invoice", invoice("cust-1"));
    const err = await store.delete("Customer", "cust-1").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ReferenceConstraintError);
    expect((err as ReferenceConstraintError).kind).toBe("in-use");
    expect(await store.get("Customer", "cust-1")).not.toBeNull();
  });

  it("lets a referenced record go once nothing refers to it, and a soft delete never conflicts", async () => {
    const store = await storeWithCustomer();
    await store.create("Invoice", invoice("cust-1"));
    expect(await store.delete("Customer", "cust-1", { soft: true })).toBe(true);
    await store.delete("Invoice", "INV-1");
    await store.update("Customer", "cust-1", { deleted: 0 });
    expect(await store.delete("Customer", "cust-1")).toBe(true);
  });

  it("keeps a JSON store from starting without a KIR document", () => {
    if (name !== "json") return;
    expect(() => new D1Store({ d1: new FakeD1Database(), layout: "json" })).toThrow(/KIR/);
  });
});

describe.each(["tables", "json"] as const)("D1 adapter (%s): unique fields", (layout) => {
  async function fromModel(): Promise<D1Store> {
    const store = await storeWith(uniqueModel(), layout);
    await store.create("Contact", { code: "ada", email: "ada@example.com", contactName: "Ada" });
    await store.create("Note", { id: "n1", title: "first" });
    return store;
  }

  it("refuses a second record with the same unique value and names the field", async () => {
    const store = await fromModel();
    const err = await refusal(() => store.create("Contact", { code: "grace", email: "ada@example.com" }));
    expect(err.entityName).toBe("Contact");
    expect(err.field).toBe("email");
    expect(await store.get("Contact", "grace")).toBeNull();
  });

  it("names the property, not the column, of a unique field", async () => {
    const store = await fromModel();
    const err = await refusal(() => store.create("Contact", { code: "grace", contactName: "Ada" }));
    expect(err.field).toBe("contactName");
  });

  it("refuses an update that takes a value another record holds, and keeps the value", async () => {
    const store = await fromModel();
    await store.create("Contact", { code: "grace", email: "grace@example.com" });
    const err = await refusal(() => store.update("Contact", "grace", { email: "ada@example.com" }));
    expect(err.field).toBe("email");
    expect((await store.get<Record<string, unknown>>("Contact", "grace"))?.email).toBe("grace@example.com");
  });

  it("accepts an update that keeps its own value, and lets a value go after a delete", async () => {
    const store = await fromModel();
    const kept = await store.update<Record<string, unknown>>("Contact", "ada", {
      email: "ada@example.com",
      contactName: "Ada L.",
    });
    expect(kept.contactName).toBe("Ada L.");
    await store.delete("Contact", "ada");
    await expect(store.create("Contact", { code: "grace2", email: "ada@example.com" })).resolves.toBeTruthy();
  });

  it("allows missing and null unique values while treating an empty string as a value", async () => {
    const store = await fromModel();
    await store.create("Contact", { code: "c2" });
    await store.create("Contact", { code: "c3", email: "" });
    await store.create("Contact", { code: "c4", email: null });
    await refusal(() => store.create("Contact", { code: "c5", email: "" }));
  });

  it("refuses a second record with the same key", async () => {
    const store = await fromModel();
    const err = await refusal(() => store.create("Note", { id: "n1", title: "second" }));
    expect(err.field).toBe("id");
  });
});

describe("D1 adapter: guarded batches and transactions", () => {
  it("rolls back every statement of a transaction when its version guard fails", async () => {
    const d1 = new FakeD1Database();
    const kir = compile({
      kerangka: "0.1",
      app: "guard-batch",
      entities: { Account: { fields: { id: "string!", name: "string!", balance: "int!" } } },
    } as never);
    const [one, two] = [new D1Store({ d1, kir }), new D1Store({ d1, kir })];
    await one.initSchema();
    await one.create("Account", { id: "a1", name: "Checking", balance: 5 });
    let opened = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = () => {
      opened += 1;
      if (opened === 2) release();
    };
    const move = (store: D1Store, balance: number, message: OutboxMessage) =>
      store.transaction(async (tx) => {
        await tx.update("Account", "a1", { balance }, { expectedVersion: 1 });
        await tx.enqueueOutbox(message);
        ready();
        await gate;
      });
    const results = await Promise.allSettled([
      move(one, 4, { id: "m-one", eventType: "Moved", payload: { to: 4 } }),
      move(two, 3, { id: "m-two", eventType: "Moved", payload: { to: 3 } }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((result) => result.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(VersionConflictError);
    expect(await one.fetchPendingOutbox()).toHaveLength(1);
    expect([3, 4]).toContain((await one.get<Record<string, unknown>>("Account", "a1"))?.balance);
  });

  it.each(layouts)(
    "rolls back follow-up writes and outbox when a guarded optimistic-lock update hits 0 rows ($name) (U36, U62)",
    async ({ options }) => {
      const raw = new FakeD1Database();
      const kir = compile({
        kerangka: "0.1",
        app: "stale-guard-batch",
        entities: {
          Account: { fields: { id: "string!", balance: "int!" } },
          AuditEntry: { fields: { id: "string!", accountId: "string!", note: "string!" } },
        },
      } as never);
      const winner = new D1Store(options(raw, kir));
      await winner.initSchema();
      await winner.create("Account", { id: "a1", balance: 100 });

      let raced = false;
      const racingD1 = {
        prepare: (sql: string) => raw.prepare(sql),
        exec: (sql: string) => raw.exec(sql),
        async batch<T = unknown>(statements: Parameters<typeof raw.batch>[0]) {
          if (!raced) {
            raced = true;
            await winner.update("Account", "a1", { balance: 250 }, { expectedVersion: 1 });
          }
          return raw.batch<T>(statements);
        },
      };

      const loser = new D1Store(options(racingD1 as unknown as FakeD1Database, kir));
      await expect(
        loser.transaction(async (tx) => {
          await tx.update("Account", "a1", { balance: 10 }, { expectedVersion: 1 });
          await tx.create("AuditEntry", { id: "audit-1", accountId: "a1", note: "should rollback" });
          await tx.enqueueOutbox({ id: "outbox-1", eventType: "Debited", payload: { balance: 10 } });
        })
      ).rejects.toBeInstanceOf(VersionConflictError);

      expect(raced).toBe(true);
      expect(await winner.get<Record<string, unknown>>("Account", "a1")).toMatchObject({ balance: 250, version: 2 });
      expect(await winner.get("AuditEntry", "audit-1")).toBeNull();
      expect(await winner.fetchPendingOutbox()).toHaveLength(0);
      raw.close();
    }
  );

  it.each(layouts)("keeps nested record, outbox, timer, and afterCommit work scoped ($name) (U36, U62)", async ({ options }) => {
    const d1 = new FakeD1Database();
    const kir = compile({
      kerangka: "0.1",
      app: "nested-transaction-scope",
      entities: {
        Account: { fields: { id: "string!", balance: "int!" } },
        AuditEntry: { fields: { id: "string!", note: "string!" } },
      },
    } as never);
    const store = new D1Store(options(d1, kir));
    await store.initSchema();
    await store.create("Account", { id: "a1", balance: 100 });
    const afterCommit: string[] = [];

    await store.transaction(async (outer) => {
      await outer.update("Account", "a1", { balance: 90 }, { expectedVersion: 1 });
      await outer.create("AuditEntry", { id: "outer", note: "committed" });
      await outer.enqueueOutbox({ id: "outer-message", eventType: "Changed", payload: {} });
      await outer.enqueueTimer({ id: "outer-timer", target: "remind", triggerAt: "2020-01-01T00:00:00.000Z" });
      await outer.afterCommit!(async () => void afterCommit.push("outer"));

      await expect(outer.transaction(async (inner) => {
        await inner.update("Account", "a1", { balance: 70 }, { expectedVersion: 2 });
        await inner.create("AuditEntry", { id: "inner", note: "rolled back" });
        await inner.enqueueOutbox({ id: "inner-message", eventType: "Changed", payload: {} });
        await inner.enqueueTimer({ id: "inner-timer", target: "remind", triggerAt: "2020-01-01T00:00:00.000Z" });
        await inner.afterCommit!(async () => void afterCommit.push("inner"));
        throw new Error("rollback nested work");
      })).rejects.toThrow("rollback nested work");

      expect(await outer.get<Record<string, unknown>>("Account", "a1")).toMatchObject({ balance: 90, version: 2 });
      expect(await outer.get("AuditEntry", "inner")).toBeNull();
      expect(await outer.fetchPendingOutbox()).toMatchObject([{ id: "outer-message" }]);
      expect(await outer.fetchDueTimers()).toMatchObject([{ id: "outer-timer" }]);
      expect(afterCommit).toEqual([]);
    });

    expect(await store.get("AuditEntry", "inner")).toBeNull();
    expect(await store.get("AuditEntry", "outer")).not.toBeNull();
    expect((await store.fetchPendingOutbox()).map(({ id }) => id)).toEqual(["outer-message"]);
    expect((await store.fetchDueTimers()).map(({ id }) => id)).toEqual(["outer-timer"]);
    expect(afterCommit).toEqual(["outer"]);
    d1.close();
  });

  it.each(layouts)("supports explicit nested scopes without AsyncLocalStorage ($name) (U45, U62)", async ({ options }) => {
    const processLike = process as unknown as { getBuiltinModule?: (id: string) => unknown };
    const original = processLike.getBuiltinModule;
    processLike.getBuiltinModule = undefined;
    const d1 = new FakeD1Database();
    try {
      const kir = compile({ kerangka: "0.1", app: "worker-transaction", entities: { Note: { fields: { id: "string!", text: "string" } } } } as never);
      const store = new D1Store(options(d1, kir));
      await store.initSchema();
      const committed: string[] = [];
      await store.transaction(async (outer) => {
        await outer.create("Note", { id: "outer", text: "kept" });
        await outer.transaction(async (inner) => {
          await inner.create("Note", { id: "inner", text: "kept" });
          await inner.afterCommit!(async () => void committed.push("inner"));
        });
      });
      expect(await store.get("Note", "outer")).not.toBeNull();
      expect(await store.get("Note", "inner")).not.toBeNull();
      expect(committed).toEqual(["inner"]);
    } finally {
      processLike.getBuiltinModule = original;
      d1.close();
    }
  });

  it.each(layouts)("refuses overlapping nested scopes without AsyncLocalStorage ($name) (U45, U62)", async ({ options }) => {
    const processLike = process as unknown as { getBuiltinModule?: (id: string) => unknown };
    const original = processLike.getBuiltinModule;
    processLike.getBuiltinModule = undefined;
    const d1 = new FakeD1Database();
    try {
      const kir = compile({ kerangka: "0.1", app: "overlapping-worker-transaction", entities: { Note: { fields: { id: "string!" } } } } as never);
      const store = new D1Store(options(d1, kir));
      await store.initSchema();
      await store.transaction(async (outer) => {
        let release!: () => void;
        let entered!: () => void;
        const waiting = new Promise<void>((resolve) => { release = resolve; });
        const started = new Promise<void>((resolve) => { entered = resolve; });
        const first = outer.transaction(async () => {
          entered();
          await waiting;
        });
        await started;
        await expect(outer.transaction(async () => undefined)).rejects.toThrow(/active nested transaction/i);
        await expect(outer.get("Note", "missing")).rejects.toThrow(/active nested transaction/i);
        release();
        await first;
      });
    } finally {
      processLike.getBuiltinModule = original;
      d1.close();
    }
  });

  it.each(layouts)("refuses an expired transaction store including afterCommit ($name) (U62)", async ({ options }) => {
    const d1 = new FakeD1Database();
    const kir = compile({ kerangka: "0.1", app: "expired-transaction", entities: { Note: { fields: { id: "string!" } } } } as never);
    const store = new D1Store(options(d1, kir));
    await store.initSchema();
    let expired: StorePort | undefined;
    await store.transaction(async (tx) => {
      expired = tx;
      await tx.create("Note", { id: "saved" });
    });

    await expect(expired!.get("Note", "saved")).rejects.toThrow(/transaction is over/i);
    await expect(expired!.afterCommit!(async () => undefined)).rejects.toThrow(/transaction is over/i);
    await expect(expired!.enqueueOutbox({ id: "expired", eventType: "Changed", payload: {} })).rejects.toThrow(/transaction is over/i);
    d1.close();
  });

  it("does not need initSchema for timers without a model", async () => {
    const store = new D1Store({ d1: new FakeD1Database() });
    await store.enqueueTimer({ id: "t1", target: "remind", triggerAt: "2020-01-01T00:00:00.000Z" });
    expect(await store.fetchDueTimers()).toMatchObject([{ id: "t1", target: "remind" }]);
  });

  it("splits and executes multi-line DDL scripts without relying on D1 exec() line splitting", async () => {
    const script = [
      "-- leading comment; ignored",
      "CREATE TABLE IF NOT EXISTS \"ddl_probe\" (",
      "  id TEXT PRIMARY KEY,",
      "  note TEXT DEFAULT 'a;b;c' /* block; comment */",
      ");",
      "CREATE INDEX IF NOT EXISTS \"ddl_probe_note\" ON \"ddl_probe\" (note);",
      "/* trailing comment only */",
    ].join("\n");
    expect(splitSqlStatements(script)).toHaveLength(2);
    const d1 = new FakeD1Database();
    await expect(d1.exec(script)).rejects.toThrow();
    await execSqlScript(d1, script);
    await d1.prepare("INSERT INTO \"ddl_probe\" (id) VALUES (?)").bind("row-1").run();
    expect(await d1.prepare("SELECT note FROM \"ddl_probe\" WHERE id = ?").bind("row-1").first("note")).toBe("a;b;c");
    d1.close();
  });
});
