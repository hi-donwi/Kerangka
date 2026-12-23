import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Client } from "pg";
import { UnknownFieldError } from "@kerangka/ports";
import { PostgresStore } from "../src/index.js";

const connectionString = process.env.KERANGKA_POSTGRES_URL;
const describePostgres = connectionString ? describe : describe.skip;

describePostgres("PostgreSQL Store integration", () => {
  const kir = compile(
    JSON.stringify({
      kerangka: "0.1",
      app: "postgres-integration",
      multitenancy: { strategy: "discriminator", field: "tenantId" },
      entities: {
        Item: {
          key: "id",
          fields: {
            id: "string!",
            qty: "int!",
            label: "string!",
          },
        },
        PriceItem: {
          key: "id",
          fields: { id: "string!", price: "decimal(12,2)!", label: "string!" },
        },
        // An SQL word, as a table and as a column.
        Order: { key: "id", fields: { id: "string!", user: "string!", qty: "int = 1" } },
        Note: { key: "id", fields: { id: "string!", title: "string!", ratio: "float", meta: "json" } },
      },
    }),
  );
  let client: Client;
  let store: PostgresStore;

  beforeAll(async () => {
    client = new Client({ connectionString });
    await client.connect();
    await client.query("DROP TABLE IF EXISTS item, price_item, note, \"order\" CASCADE");
    store = new PostgresStore({
      kir,
      executor: {
        query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) =>
          (await client.query(sql, params)) as unknown as { rows: R[] },
      },
    });
    await store.initSchema();
  });

  afterAll(async () => {
    await client.query("DROP TABLE IF EXISTS item, price_item, note, \"order\" CASCADE");
    await client.end();
  });

  it("filters, searches, sorts, paginates, and isolates tenants against PostgreSQL", async () => {
    await store.create("Item", { id: "a-1", tenantId: "tenant-a", qty: 10, label: "Alpha" }, { tenantId: "tenant-a" });
    await store.create("Item", { id: "a-2", tenantId: "tenant-a", qty: 20, label: "Beta" }, { tenantId: "tenant-a" });
    await store.create("Item", { id: "b-1", tenantId: "tenant-b", qty: 99, label: "Alpha" }, { tenantId: "tenant-b" });

    const result = await store.find("Item", undefined, {
      tenantId: "tenant-a",
      where: [">", ["get", "qty"], 5],
      search: "a",
      sort: { qty: "desc" },
      limit: 10,
      offset: 0,
    });

    expect(result.total).toBe(2);
    expect(result.items.map((item) => item.id)).toEqual(["a-2", "a-1"]);
    expect(result.items.every((item) => item.tenantId === "tenant-a")).toBe(true);
  });

  it("pushes decimal predicates without the numeric-string ordering bug", async () => {
    await store.create("PriceItem", { id: "p-1", price: 9.5, label: "small" }, { tenantId: "tenant-a" });
    await store.create("PriceItem", { id: "p-2", price: 20, label: "medium" }, { tenantId: "tenant-a" });
    await store.create("PriceItem", { id: "p-3", price: 100, label: "large" }, { tenantId: "tenant-a" });

    const result = await store.find("PriceItem", undefined, {
      tenantId: "tenant-a",
      where: [">", ["get", "price"], 20] as never,
    });
    expect(result.items.map((item) => item.id)).toEqual(["p-3"]);
  });

  it("keeps and compares a decimal that no JavaScript number holds", async () => {
    const wide = { id: "w-1", price: "9999999999.99", label: "wide" };
    await store.create("PriceItem", wide, { tenantId: "tenant-w" });
    await client.query("ALTER TABLE price_item ALTER COLUMN price TYPE NUMERIC(28, 2)");
    await store.create("PriceItem", { id: "w-2", price: "9007199254740992.50", label: "wider" }, { tenantId: "tenant-w" });
    const found = await store.find<Record<string, unknown>>("PriceItem", undefined, {
      tenantId: "tenant-w",
      where: [">", ["get", "price"], 9007199254740992] as never,
    });
    expect(found.items.map((item) => [item.id, item.price])).toEqual([["w-2", "9007199254740992.50"]]);
  });

  it("refuses a name that is no column, whether or not it could be one, and runs none of it", async () => {
    await store.create("Order", { id: "o-1", user: "ana" }, { tenantId: "tenant-a" });
    const names = ["1=1)or(id", "id = id or id", "(select/**/1)", "nope", 'id" = "id'];
    for (const name of names) {
      const attempts = [
        () => store.find("Order", { [name]: "x" }, { tenantId: "tenant-b" }),
        () => store.find("Order", undefined, { tenantId: "tenant-b", sort: { [name]: "asc" } }),
        () => store.create("Order", { id: "o-x", user: "x", [name]: "x" }, { tenantId: "tenant-b" }),
        () => store.update("Order", "o-1", { [name]: "x" }, { tenantId: "tenant-a" }),
      ];
      for (const attempt of attempts) {
        expect(await attempt().catch((error: unknown) => error), name).toBeInstanceOf(UnknownFieldError);
      }
    }
    expect(await store.get("Order", "o-x", { tenantId: "tenant-b" })).toBeNull();
  });

  it("keeps a write inside its tenant, and says when a delete removed nothing", async () => {
    await store.create("Order", { id: "o-2", user: "budi", tenantId: "tenant-b" }, { tenantId: "tenant-a" });
    expect(await store.get("Order", "o-2", { tenantId: "tenant-b" })).toBeNull();
    const read = (await store.get<Record<string, unknown>>("Order", "o-2", { tenantId: "tenant-a" }))!;
    expect(read).toMatchObject({ user: "budi", tenantId: "tenant-a" });

    const updated = await store.update("Order", "o-2", { ...read, qty: 7, tenantId: "tenant-b" }, { tenantId: "tenant-a" });
    expect(updated).toMatchObject({ qty: 7, tenantId: "tenant-a" });

    expect(await store.delete("Order", "o-2", { tenantId: "tenant-b" })).toBe(false);
    expect(await store.delete("Order", "o-2", { tenantId: "tenant-b", soft: true })).toBe(false);
    expect(await store.delete("Order", "o-2", { tenantId: "tenant-a" })).toBe(true);
    expect(await store.delete("Order", "o-2", { tenantId: "tenant-a" })).toBe(false);
  });

  it("sorts and filters by what the store keeps itself", async () => {
    const found = await store.find("Order", { version: 1 }, { tenantId: "tenant-a", sort: { createdAt: "desc" }, limit: 5 });
    expect(found.items.length).toBeGreaterThan(0);
  });

  it("keeps a json document whole in a table that 0.1.11 made, however often the record is saved", async () => {
    // Until 0.2.0 both columns were TEXT, and `initSchema` leaves the type of a column alone.
    await client.query("ALTER TABLE note ALTER COLUMN ratio TYPE TEXT, ALTER COLUMN meta TYPE TEXT");
    const tenant = { tenantId: "tenant-a" };
    await client.query(
      `INSERT INTO note (id, tenant_id, title, ratio, meta) VALUES
         ('n-1', 'tenant-a', 'one', '1.5', '{"k":[1]}'), ('n-2', 'tenant-a', 'two', '10', 'plain text')`,
    );
    const stored = async (id: string) => (await client.query("SELECT meta FROM note WHERE id = $1", [id])).rows[0].meta;

    for (const title of ["first", "second", "third"]) {
      const read = (await store.get<Record<string, unknown>>("Note", "n-1", tenant))!;
      expect(read).toMatchObject({ ratio: 1.5, meta: { k: [1] } });
      expect(await store.update("Note", "n-1", { ...read, title }, tenant)).toMatchObject({ title, meta: { k: [1] } });
    }
    expect(JSON.parse(await stored("n-1"))).toEqual({ k: [1] });

    // A text was kept without its quotes then. It stays that text.
    for (const title of ["first", "second"]) {
      const read = (await store.find<Record<string, unknown>>("Note", { id: "n-2" }, tenant)).items[0]!;
      expect(read.meta).toBe("plain text");
      await store.update("Note", "n-2", { ...read, title }, tenant);
    }
    expect(await stored("n-2")).toBe('"plain text"');
  });

  it("compares a float as a number in a table that 0.1.11 made, before and after its column is changed", async () => {
    const tenant = { tenantId: "tenant-f" };
    await client.query("ALTER TABLE note ALTER COLUMN ratio TYPE TEXT");
    await client.query(
      `INSERT INTO note (id, tenant_id, title, ratio) VALUES
         ('f-1', 'tenant-f', 'one', '1.5'), ('f-2', 'tenant-f', 'two', '9'), ('f-3', 'tenant-f', 'three', '10'),
         ('f-4', 'tenant-f', 'four', '100'), ('f-5', 'tenant-f', 'blank', ''), ('f-6', 'tenant-f', 'none', NULL)`,
    );
    const ratio = ["get", "ratio"];
    const ratios = async (filter?: Record<string, unknown>, options?: Record<string, unknown>) =>
      (await store.find<{ ratio: number | null }>("Note", filter, { ...tenant, ...options })).items.map((item) => item.ratio);
    const check = async () => {
      expect(await ratios(undefined, { sort: { ratio: "asc" } })).toEqual([1.5, 9, 10, 100, null, null]);
      expect(await ratios(undefined, { sort: { ratio: "asc" }, limit: 2, offset: 1 })).toEqual([9, 10]);
      expect(await ratios({ ratio: 10 })).toEqual([10]);
      expect(await ratios(undefined, { where: [">", ratio, 9.5], sort: { ratio: "asc" } })).toEqual([10, 100]);
      expect(await ratios(undefined, { where: ["is_null", ratio] })).toEqual([null, null]);
      expect(await store.find("Note", undefined, { ...tenant, where: [">", ratio, 9.5], exactPage: { limit: 1, offset: 0 } }))
        .toMatchObject({ total: 2, exact: true });
    };

    // A store that has not looked at the table yet, as after the upgrade.
    store = new PostgresStore({ kir, executor: store.executor });
    await check();
    // The statement of the changelog, while the same store goes on.
    await client.query("ALTER TABLE note ALTER COLUMN ratio TYPE DOUBLE PRECISION USING NULLIF(ratio, '')::double precision");
    await check();
    store = new PostgresStore({ kir, executor: store.executor });
    await check();
  });
});
