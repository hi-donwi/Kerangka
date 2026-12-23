import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compile } from "@kerangka/compiler";
import { ReferenceConstraintError, StoreScheduler, UniqueConstraintError } from "@kerangka/ports";
import { createSchedulerTestKit, createStoreTestKit, storeTestKitModel } from "@kerangka/ports/test-kits";
import { SqliteStore } from "../src/index.js";

// Reusable standard certification test kit
createStoreTestKit("SqliteStore", () => new SqliteStore(), { withoutModel: true });
createStoreTestKit("SqliteStore with a model", () => {
  const store = new SqliteStore({ kir: compile(storeTestKitModel as never) });
  store.initSchema();
  return store;
});
createSchedulerTestKit("StoreScheduler over SQLite", () => new StoreScheduler(new SqliteStore()));

describe("SQLite Store Adapter (KIR-based)", () => {
  const examplesDir = resolve(__dirname, "../../../examples");

  it("reads a float as a number from a table that 0.1.11 made", async () => {
    const kir = compile({
      kerangka: "0.1",
      app: "sqlite-float-text",
      entities: { Task: { fields: { id: "string!", ratio: "float" } } },
    } as never);
    const store = new SqliteStore({ kir });
    store.db.exec("CREATE TABLE task (id TEXT PRIMARY KEY, ratio TEXT, created_at TEXT, updated_at TEXT, created_by TEXT, updated_by TEXT)");
    store.initSchema();
    store.db.exec("INSERT INTO task (id, ratio) VALUES ('t1', '1.5'), ('t2', NULL)");

    expect(await store.get("Task", "t1")).toMatchObject({ ratio: 1.5 });
    expect(await store.get("Task", "t2")).toMatchObject({ ratio: null });
    expect(await store.update("Task", "t1", { ratio: 10 })).toMatchObject({ ratio: 10 });
  });

  it("compares a float as a number in a table that 0.1.11 made", async () => {
    const kir = compile({
      kerangka: "0.1",
      app: "sqlite-float-order",
      entities: { Task: { fields: { id: "string!", ratio: "float" } } },
    } as never);
    const store = new SqliteStore({ kir });
    store.db.exec("CREATE TABLE task (id TEXT PRIMARY KEY, ratio TEXT, created_at TEXT, updated_at TEXT, created_by TEXT, updated_by TEXT)");
    store.initSchema();
    store.db.exec("INSERT INTO task (id, ratio) VALUES ('t1', '100.0'), ('t2', '9.0'), ('t3', '10.0'), ('t4', '1.5'), ('t5', '')");
    const ratios = async (filter?: Record<string, unknown>, options?: Record<string, unknown>) =>
      (await store.find<{ ratio: number | null }>("Task", filter, options)).items.map((item) => item.ratio);

    expect(await ratios(undefined, { sort: { ratio: "asc" } })).toEqual([null, 1.5, 9, 10, 100]);
    expect(await ratios(undefined, { sort: { ratio: "desc" }, limit: 2 })).toEqual([100, 10]);
    expect(await ratios({ ratio: 10 })).toEqual([10]);
    // A range stays with the engine there, which gets every record it could keep.
    expect(await ratios(undefined, { where: [">", ["get", "ratio"], 9.5] })).toEqual(expect.arrayContaining([10, 100]));
  });

  it("upgrades an existing table with runtime system columns", async () => {
    const kir = compile({
      kerangka: "0.1",
      app: "sqlite-system-columns",
      entities: { Task: { fields: { id: "string!", title: "string!" } } },
    } as never);
    const store = new SqliteStore({ kir });
    store.db.exec('CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT, created_by TEXT, updated_by TEXT)');

    store.initSchema();

    const columns = store.db.prepare('PRAGMA table_info("task")').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "title",
      "created_at",
      "updated_at",
      "created_by",
      "updated_by",
      "version",
      "deleted",
      "deleted_at",
    ]);
    expect((await store.create("Task", { id: "task-1", title: "Existing table" })).version).toBe(1);
    await store.delete("Task", "task-1", { soft: true });
    expect(await store.get("Task", "task-1")).toBeNull();
  });

  it("initializes schema and performs CRUD on Todo entity", async () => {
    const raw = readFileSync(resolve(examplesDir, "todo.kerangka.json"), "utf8");
    const kir = compile(raw);

    const store = new SqliteStore({ kir });
    store.initSchema();

    // 1. Create
    const created = await store.create("Todo", {
      id: "todo-1",
      title: "Write documentation",
      completed: false,
      priority: "high",
    });
    expect(created.id).toBe("todo-1");
    expect(created.title).toBe("Write documentation");
    expect(created.completed).toBe(false);

    // 2. Get
    const fetched = await store.get("Todo", "todo-1");
    expect(fetched).toEqual(created);

    // 3. Update
    const updated = await store.update("Todo", "todo-1", {
      completed: true,
    });
    expect(updated.completed).toBe(true);

    // 4. Find
    const list = await store.find("Todo", { priority: "high" });
    expect(list.total).toBe(1);
    expect(list.items[0]?.title).toBe("Write documentation");

    // 5. Delete
    const deleted = await store.delete("Todo", "todo-1");
    expect(deleted).toBe(true);

    const afterDelete = await store.get("Todo", "todo-1");
    expect(afterDelete).toBeNull();
  });

  it("strictly enforces tenant isolation on multitenant Inventory entity", async () => {
    const raw = readFileSync(resolve(examplesDir, "inventory.kerangka.json"), "utf8");
    const kir = compile(raw);

    const store = new SqliteStore({ kir });
    store.initSchema();

    // Tenant A creates item SKU-1
    await store.create(
      "StockItem",
      {
        sku: "SKU-1",
        name: "Widget A",
        quantity: 100,
        reserved: 10,
        unitCost: 15.5,
      },
      { tenantId: "tenant-alpha" }
    );

    // Tenant B creates item with same SKU-1 (isolated via composite PK)
    await store.create(
      "StockItem",
      {
        sku: "SKU-1",
        name: "Widget B",
        quantity: 50,
        reserved: 5,
        unitCost: 20.0,
      },
      { tenantId: "tenant-beta" }
    );

    // Query Tenant Alpha
    const alphaItem = await store.get("StockItem", "SKU-1", { tenantId: "tenant-alpha" });
    expect(alphaItem).toBeDefined();
    expect(alphaItem?.name).toBe("Widget A");
    expect(alphaItem?.quantity).toBe(100);

    // Query Tenant Beta
    const betaItem = await store.get("StockItem", "SKU-1", { tenantId: "tenant-beta" });
    expect(betaItem).toBeDefined();
    expect(betaItem?.name).toBe("Widget B");
    expect(betaItem?.quantity).toBe(50);

    // List for Tenant Beta only
    const betaList = await store.find("StockItem", {}, { tenantId: "tenant-beta" });
    expect(betaList.total).toBe(1);
    expect(betaList.items[0]?.name).toBe("Widget B");
  });

  it("pushes compound predicates and multi-key sort into SQLite", async () => {
    const raw = readFileSync(resolve(examplesDir, "inventory.kerangka.json"), "utf8");
    const kir = compile(raw);
    const store = new SqliteStore({ kir });
    store.initSchema();

    for (let i = 0; i < 30; i += 1) {
      await store.create("StockItem", {
        sku: `SKU-${i}`,
        name: `Widget ${i}`,
        quantity: i,
        reserved: i % 3,
        unitCost: 10,
      }, { tenantId: "tenant-a" });
    }

    const result = await store.find("StockItem", undefined, {
      tenantId: "tenant-a",
      where: ["and", [">=", ["get", "quantity"], 20], ["like", ["get", "name"], "Widget"]],
      sort: { quantity: "desc", sku: "asc" },
      limit: 5,
      offset: 0,
    });

    expect(result.total).toBe(10);
    expect(result.items.map((item) => item.quantity)).toEqual([29, 28, 27, 26, 25]);
  });

  it("rolls back failed operations in a transaction", async () => {
    const raw = readFileSync(resolve(examplesDir, "todo.kerangka.json"), "utf8");
    const kir = compile(raw);

    const store = new SqliteStore({ kir });
    store.initSchema();

    await expect(
      store.transaction(async (tx) => {
        await tx.create("Todo", {
          id: "tx-todo-1",
          title: "Rollback candidate",
          completed: false,
          priority: "low",
        });
        // Intentionally throw
        throw new Error("Abort transaction");
      })
    ).rejects.toThrow("Abort transaction");

    const item = await store.get("Todo", "tx-todo-1");
    expect(item).toBeNull();
  });
});

describe("SQLite Store Adapter: references", () => {
  const invoicing = readFileSync(resolve(__dirname, "../../../examples/invoicing.kerangka.json"), "utf8");

  async function storeWithCustomer() {
    const store = new SqliteStore({ kir: compile(invoicing) });
    store.initSchema();
    await store.create("Customer", { id: "cust-1", name: "Acme", email: "billing@acme.example" });
    return store;
  }

  const invoice = (customer: string) => ({ number: "INV-1", customer, dueDate: "2026-02-01" });

  it("answers a create that points at nothing with a missing-target error", async () => {
    const store = await storeWithCustomer();
    const err = await store.create("Invoice", invoice("cust-nope")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReferenceConstraintError);
    expect((err as ReferenceConstraintError).kind).toBe("missing-target");
    expect((err as ReferenceConstraintError).entityName).toBe("Invoice");
    expect((err as ReferenceConstraintError).recordId).toBe("INV-1");
    expect(await store.get("Invoice", "INV-1")).toBeNull();
  });

  it("answers an update that points at nothing with a missing-target error", async () => {
    const store = await storeWithCustomer();
    await store.create("Invoice", invoice("cust-1"));
    const err = await store.update("Invoice", "INV-1", { customer: "cust-nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReferenceConstraintError);
    expect((err as ReferenceConstraintError).kind).toBe("missing-target");
    expect((await store.get("Invoice", "INV-1"))?.customer).toBe("cust-1");
  });

  it("answers a delete of a record that is still referenced with an in-use error", async () => {
    const store = await storeWithCustomer();
    await store.create("Invoice", invoice("cust-1"));
    const err = await store.delete("Customer", "cust-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReferenceConstraintError);
    expect((err as ReferenceConstraintError).kind).toBe("in-use");
    expect((err as ReferenceConstraintError).entityName).toBe("Customer");
    expect((err as ReferenceConstraintError).recordId).toBe("cust-1");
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

  it("leaves every other constraint error as it was", async () => {
    const store = await storeWithCustomer();
    // A required reference left out is a NOT NULL violation: not a reference to nothing, not a repeat.
    const err = await store.create("Invoice", { number: "INV-9", dueDate: "2026-02-01" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ReferenceConstraintError);
    expect(err).not.toBeInstanceOf(UniqueConstraintError);
    expect((err as Error).message).toMatch(/NOT NULL constraint failed/);
  });
});

describe("SQLite Store Adapter: keys and unique fields", () => {
  const model = {
    kerangka: "0.1",
    app: "unique-keys",
    entities: {
      Contact: { fields: { code: "string! unique", email: "string unique", contactName: "string unique" } },
      Note: { fields: { id: "string!", title: "string unique" } },
    },
  } as never;

  /** The table is built from the first record, as it is when nobody ran `initSchema`. */
  async function fromData() {
    const store = new SqliteStore({ kir: compile(model) });
    await store.create("Contact", { code: "ada", email: "ada@example.com", contactName: "Ada" });
    await store.create("Note", { id: "n1", title: "first" });
    return store;
  }

  /** The table comes from the DDL, which declares the unique columns itself. */
  async function fromSchema() {
    const store = new SqliteStore({ kir: compile(model) });
    store.initSchema();
    await store.create("Contact", { code: "ada", email: "ada@example.com", contactName: "Ada" });
    await store.create("Note", { id: "n1", title: "first" });
    return store;
  }

  async function refusal(run: () => Promise<unknown>): Promise<UniqueConstraintError> {
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UniqueConstraintError);
    return err as UniqueConstraintError;
  }

  for (const [label, build] of [
    ["a table built from data", fromData],
    ["a table built from the DDL", fromSchema],
  ] as const) {
    describe(label, () => {
      it("refuses a second record with the same key and names the key", async () => {
        const store = await build();
        const err = await refusal(() => store.create("Contact", { code: "ada", email: "other@example.com" }));
        expect(err.entityName).toBe("Contact");
        expect(err.field).toBe("code");
        expect((await store.find("Contact")).total).toBe(1);
      });

      it("refuses a second record with the same id when the key is id", async () => {
        const store = await build();
        const err = await refusal(() => store.create("Note", { id: "n1", title: "second" }));
        expect(err.field).toBe("id");
      });

      it("refuses a create that repeats a unique field", async () => {
        const store = await build();
        const err = await refusal(() => store.create("Contact", { code: "grace", email: "ada@example.com" }));
        expect(err.field).toBe("email");
        expect(await store.get("Contact", "grace")).toBeNull();
      });

      it("names the property, not the column, of a unique field", async () => {
        const store = await build();
        const err = await refusal(() => store.create("Contact", { code: "grace", contactName: "Ada" }));
        expect(err.field).toBe("contactName");
      });

      it("refuses an update that takes a value another record holds", async () => {
        const store = await build();
        await store.create("Contact", { code: "grace", email: "grace@example.com" });
        const err = await refusal(() => store.update("Contact", "grace", { email: "ada@example.com" }));
        expect(err.field).toBe("email");
        expect((await store.get("Contact", "grace"))?.email).toBe("grace@example.com");
      });

      it("accepts an update that keeps the value the record already has", async () => {
        const store = await build();
        const updated = await store.update("Contact", "ada", { email: "ada@example.com", contactName: "Ada L." });
        expect(updated.contactName).toBe("Ada L.");
      });

      it("lets a value go once the record that held it is deleted", async () => {
        const store = await build();
        await store.delete("Contact", "ada");
        await expect(store.create("Contact", { code: "grace", email: "ada@example.com" })).resolves.toBeTruthy();
      });
    });
  }

  it("allows missing and null unique values while treating an empty string as a value", async () => {
    const store = await fromData();
    await store.create("Contact", { code: "c2" });
    await store.create("Contact", { code: "c3", email: "" });
    await store.create("Contact", { code: "c4", email: null });
    await refusal(() => store.create("Contact", { code: "c5", email: "" }));
    expect((await store.find("Contact")).total).toBe(4);
  });

  it("enforces the same empty-string uniqueness on DDL-created tables", async () => {
    const store = await fromSchema();
    await store.create("Contact", { code: "c2", email: "" });
    await refusal(() => store.create("Contact", { code: "c3", email: "" }));
  });
});

describe("SQLite Store Adapter: work that several processes share (ADR-0059)", () => {
  const inFile = async (test: (file: string) => Promise<void>) => {
    const directory = mkdtempSync(join(tmpdir(), "kerangka-shared-"));
    try {
      await test(join(directory, "shared.db"));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  it("gives each message to one of two stores on the same file", () => inFile(async (file) => {
    const [one, two] = [new SqliteStore({ dbPath: file }), new SqliteStore({ dbPath: file })];
    for (let n = 0; n < 20; n++) await one.enqueueOutbox({ id: `m${n}`, eventType: "E", payload: {} });
    const taken: string[] = [];
    for (let round = 0; round < 3; round++) {
      const claims = await Promise.all([one, two].map((store, index) => store.claimOutbox({ owner: `s${index}`, leaseMs: 60_000 }, 5)));
      taken.push(...claims.flat().map(({ id }) => id));
    }
    expect(new Set(taken).size).toBe(20);
    expect(taken).toHaveLength(20);
    one.db.close();
    two.db.close();
  }));

  it("takes over a file of 0.2.0, with a text that is no JSON", () => inFile(async (file) => {
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE _outbox (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, payload TEXT NOT NULL, aggregate_id TEXT,
        aggregate_type TEXT, tenant_id TEXT, created_at TEXT NOT NULL, dispatched_at TEXT);
      CREATE TABLE _timers (id TEXT PRIMARY KEY, target TEXT NOT NULL, payload TEXT, trigger_at TEXT NOT NULL, dispatched_at TEXT);
      INSERT INTO _outbox VALUES ('old', 'E', 'hello', NULL, NULL, NULL, '2020-01-01T00:00:00.000Z', NULL);
      INSERT INTO _timers VALUES ('old', 'Order.close', '{"a":1}', '2020-01-01T00:00:00.000Z', NULL);
    `);
    old.close();
    const store = new SqliteStore({ dbPath: file });
    const claim = { owner: "one", leaseMs: 60_000 };
    expect(await store.claimOutbox(claim)).toMatchObject([{ id: "old", payload: "hello" }]);
    expect(await store.claimDueTimers(claim)).toMatchObject([{ id: "old", payload: { a: 1 } }]);
    store.db.close();
  }));

  it.each(["delete", "wal"])("lets no other process write between what a transaction reads and writes (journal: %s)", (journal) => inFile(async (file) => {
    const [one, two] = [new SqliteStore({ dbPath: file }), new SqliteStore({ dbPath: file })];
    one.db.exec(`PRAGMA journal_mode = ${journal}`);
    two.db.exec("PRAGMA busy_timeout = 0");
    await one.create("Stock", { id: "s", qty: 5 });
    await one.transaction(async (tx) => {
      const stock = await tx.get<{ qty: number }>("Stock", "s");
      await expect(two.update("Stock", "s", { qty: 100 })).rejects.toThrow(/locked/);
      await tx.update("Stock", "s", { qty: stock!.qty - 1 });
    });
    expect(await two.get("Stock", "s")).toMatchObject({ qty: 4 });
    one.db.close();
    two.db.close();
  }));
});
