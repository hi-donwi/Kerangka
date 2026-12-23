import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { compile, diffDatabaseSchema, generateDDL } from "@kerangka/compiler";
import { Pool } from "pg";
import { PostgresStore, type PostgresExecutor } from "../src/index.js";

/** A database that was migrated accepts and refuses what one that was created from the new model does. */
const connectionString = process.env.KERANGKA_POSTGRES_URL;
const SCHEMA = "migrated_models";

type Fields = Record<string, unknown>;
const modelWith = (fields: Fields, tenants = false) =>
  compile({
    kerangka: "0.1",
    app: "shop",
    ...(tenants ? { multitenancy: { strategy: "discriminator", field: "orgId" } } : {}),
    entities: {
      Customer: { fields: { id: "string!" } },
      Supplier: { fields: { id: "string!" } },
      Item: { key: "id", fields: { id: "string!", ...fields } },
    },
  } as never);

const int = (limits: object) => ({ type: "int", ...limits });
const before: Fields = { name: "string", kind: "enum(a, b)", qty: int({ min: 1, max: 9 }), code: "string unique", owner: "ref(Customer)" };
const changes: Array<[string, Fields]> = [
  ["a reference that is added", { ...before, supplier: "ref(Supplier)" }],
  ["a limited and a unique column that are added", { ...before, size: int({ min: 0, max: 5 }), mail: "string unique" }],
  ["a field that becomes unique", { ...before, name: "string unique" }],
  ["a field that stops being unique", { ...before, code: "string" }],
  ["an enum with one value more", { ...before, kind: "enum(a, b, c)" }],
  ["an enum with another value", { ...before, kind: "enum(a, c)" }],
  ["an enum that becomes a text", { ...before, kind: "string" }],
  ["wider and narrower bounds", { ...before, qty: int({ min: 2, max: 20 }) }],
  ["bounds that go", { ...before, qty: "int" }],
  ["a default that comes", { ...before, qty: int({ min: 1, max: 9, default: 5 }) }],
  ["a reference to something else", { ...before, owner: "ref(Supplier)" }],
  ["a reference that becomes a text", { ...before, owner: "string" }],
  ["a text that becomes a reference", { ...before, name: "ref(Customer)" }],
  [
    "renamed columns",
    {
      name: "string",
      sort: { type: "enum", values: ["a", "b"], renamedFrom: "kind" },
      amount: int({ min: 1, max: 9, renamedFrom: "qty" }),
      sku: { type: "string", unique: true, renamedFrom: "code" },
      buyer: { type: "ref", target: "Customer", renamedFrom: "owner" },
    },
  ],
  ["columns that go", { name: "string" }],
];

describe.skipIf(!connectionString)("a migrated PostgreSQL database", () => {
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${SCHEMA}` });
  const reset = () => pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
  const lines = async (sql: string) =>
    (await pool.query(sql)).rows.map((row: Record<string, unknown>) => Object.values(row).join(" | ")).sort();

  /** What the table holds its rows to, and what belongs to it under a name that a later migration looks for. */
  const shape = async () => ({
    columns: await lines(`SELECT attname, format_type(atttypid, atttypmod), attnotnull, pg_get_expr(adbin, adrelid)
      FROM pg_attribute LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum
      WHERE attrelid = 'item'::regclass AND attnum > 0 AND NOT attisdropped`),
    constraints: await lines(`SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'item'::regclass AND contype IN ('c', 'f')`),
    indexes: (await lines(`SELECT indexdef FROM pg_indexes WHERE schemaname = '${SCHEMA}' AND tablename = 'item'`))
      // A constraint of a new table and the index of a migration keep the same values apart.
      .map((sql) => (sql.startsWith("CREATE UNIQUE") ? sql.replace(/INDEX \S+ ON/, "INDEX ON") : sql))
      .sort(),
  });

  beforeEach(reset);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  for (const tenants of [false, true]) {
    describe(tenants ? "with tenants" : "without tenants", () => {
      const from = modelWith(before, tenants);

      it.each(changes)("has the shape of a new one after %s, and after its way back", async (_what, fields) => {
        const to = modelWith(fields, tenants);
        await pool.query(generateDDL(to));
        const target = await shape();
        await reset();
        await pool.query(generateDDL(from));
        const start = await shape();
        await pool.query(diffDatabaseSchema(from, to).sql);
        expect(await shape()).toEqual(target);
        await pool.query(diffDatabaseSchema(to, from).sql);
        expect(await shape()).toEqual(start);
        expect(diffDatabaseSchema(to, to).steps).toEqual([]);
      });

      it("can be migrated once more after its columns were renamed", async () => {
        const renamed = modelWith(changes.find(([what]) => what === "renamed columns")![1], tenants);
        const bare = modelWith({ name: "string", sort: "string", amount: "int", sku: "string", buyer: "string" }, tenants);
        await pool.query(generateDDL(from));
        await pool.query(diffDatabaseSchema(from, renamed).sql);
        await pool.query(diffDatabaseSchema(renamed, bare).sql);
        const migrated = await shape();
        await reset();
        await pool.query(generateDDL(bare));
        expect(migrated).toEqual(await shape());
      });
    });
  }

  it("takes both versions of an application between the two phases", async () => {
    const [old, next] = [modelWith({ kind: "enum(a, b)" }), modelWith({ kind: "enum(b, c)" })];
    const insert = (id: string, kind: string) => pool.query(`INSERT INTO "item" ("id", "kind") VALUES ('${id}', '${kind}')`);
    await pool.query(generateDDL(old));
    await pool.query(diffDatabaseSchema(old, next, { phase: "expand" }).sql);
    await insert("1", "a");
    await insert("2", "c");
    await pool.query(`DELETE FROM "item" WHERE "kind" = 'a'`);
    await pool.query(diffDatabaseSchema(old, next, { phase: "contract" }).sql);
    await insert("3", "b");
    await expect(insert("4", "a")).rejects.toThrow(/item_kind_check/);
  });

  it("keeps values apart within a tenant once its tables are created again, where 0.2.0 did so across all", async () => {
    const kir = modelWith({ code: "string unique" }, true);
    await pool.query(generateDDL(kir));
    await pool.query(`DROP INDEX "uq_item_code"; ALTER TABLE "item" ADD UNIQUE ("code")`);
    const store = new PostgresStore({ kir, executor: pool as unknown as PostgresExecutor });
    await store.initSchema();
    await store.create("Item", { id: "1", code: "x" }, { tenantId: "one" });
    await store.create("Item", { id: "1", code: "x" }, { tenantId: "two" });
    await expect(store.create("Item", { id: "2", code: "x" }, { tenantId: "two" })).rejects.toMatchObject({ field: "code" });
    await expect(store.create("Item", { id: "1" }, { tenantId: "two" })).rejects.toMatchObject({ field: "id" });
  });

  it("is created in a schema of its own only where every connection looks there", async () => {
    const kir = modelWith({ name: "string" });
    const elsewhere = new Pool({ connectionString, max: 2 });
    try {
      const lost = new PostgresStore({ kir, executor: elsewhere as unknown as PostgresExecutor });
      await expect(lost.initSchema({ schema: SCHEMA })).rejects.toThrow(`-c search_path=${SCHEMA}`);
    } finally {
      await elsewhere.end();
    }
    const store = new PostgresStore({ kir, executor: pool as unknown as PostgresExecutor });
    await store.initSchema({ schema: SCHEMA });
    expect(await store.create("Item", { id: "1", name: "x" })).toMatchObject({ id: "1" });
  });
});
