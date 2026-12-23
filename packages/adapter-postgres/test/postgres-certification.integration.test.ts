import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { ReferenceConstraintError, StoreScheduler } from "@kerangka/ports";
import { createSchedulerTestKit, createStoreTestKit, storeTestKitModel } from "@kerangka/ports/test-kits";
import { Client, Pool } from "pg";
import { PostgresStore, type PostgresExecutor } from "../src/index.js";

/**
 * The certification kit on a real database, over a pool and over a single connection. A pool gives
 * every statement whichever connection is free, so a store that sends `BEGIN` to the pool runs its
 * transaction on several connections at once.
 */
const connectionString = process.env.KERANGKA_POSTGRES_URL;
const SCHEMA = "store_certification";
const options = `-c search_path=${SCHEMA}`;
const kir = compile(storeTestKitModel as never);

describe.skipIf(!connectionString)("PostgreSQL certification", () => {
  let pool: Pool;
  let client: Client;

  beforeAll(async () => {
    pool = new Pool({ connectionString, max: 4, options });
    client = new Client({ connectionString, options });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    await new PostgresStore({ kir, executor: client as unknown as PostgresExecutor }).initSchema();
  });

  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await Promise.all([client.end(), pool.end()]);
  });

  const empty = async () => {
    const { rows } = await client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = $1", [SCHEMA]);
    await client.query(`TRUNCATE ${rows.map(({ tablename }) => `"${tablename}"`).join(", ")} CASCADE`);
  };

  for (const [name, executor] of [["a pool", () => pool], ["one connection", () => client]] as const) {
    createStoreTestKit(`PostgresStore over ${name}`, async () => {
      await empty();
      return new PostgresStore({ kir, executor: executor() as unknown as PostgresExecutor });
    });
  }

  createSchedulerTestKit("StoreScheduler over PostgreSQL", async () => {
    await empty();
    return new StoreScheduler(new PostgresStore({ kir, executor: pool as unknown as PostgresExecutor }));
  });

  it("leaves no connection in a transaction, and runs many at once on few connections", async () => {
    await empty();
    const store = new PostgresStore({ kir, executor: pool as unknown as PostgresExecutor });
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, index) =>
        store.transaction(async (tx) => {
          await tx.create("Account", { name: `n${index}`, balance: index });
          if (index % 4 === 0) throw new Error("Abort transaction");
        }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(30);
    expect((await store.find("Account")).total).toBe(30);
    const { rows } = await client.query<{ open: number }>(
      "SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND query LIKE '%account%'",
    );
    expect(rows[0]!.open).toBe(0);
    expect(pool.totalCount).toBeLessThanOrEqual(4);
  });
});

/** Each of these made PostgreSQL refuse the generated schema, or a write to it. */
describe.skipIf(!connectionString)("generated schemas on PostgreSQL", () => {
  const team = { id: "string!", name: "string!" };
  const tenancy = { strategy: "discriminator", field: "tenantId" };
  const shapes: Record<string, { entities: Record<string, unknown>; multitenancy?: unknown }> = {
    "a reference to a later table": { entities: { Person: { fields: { id: "string!", team: "ref(Team)" } }, Team: { fields: team } } },
    "tables that refer to each other": {
      entities: { Person: { fields: { id: "string!", team: "ref(Team)" } }, Team: { fields: { ...team, lead: "ref(Person)" } } },
    },
    "a reference inside a tenant": {
      entities: { Team: { fields: team }, Person: { fields: { id: "string!", team: "ref(Team)" } } },
      multitenancy: tenancy,
    },
    "a declared tenant field": {
      entities: { Team: { fields: { ...team, tenantId: "string!" } }, Person: { fields: { id: "string!", team: "ref(Team)" } } },
      multitenancy: tenancy,
    },
  };

  it.each(Object.entries(shapes))("creates %s, twice, and holds the reference", async (_name, shape) => {
    const client = new Client({ connectionString, options: "-c search_path=generated_schema" });
    await client.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS generated_schema CASCADE; CREATE SCHEMA generated_schema");
      const model = compile({ kerangka: "0.1", app: "shape", ...shape } as never);
      const store = new PostgresStore({ kir: model, executor: client as unknown as PostgresExecutor });
      await store.initSchema();
      await store.initSchema();
      const tenant = shape.multitenancy ? { tenantId: "a" } : {};
      await store.create("Team", { id: "t", name: "Core" }, tenant);
      await store.create("Person", { id: "p", team: "t" }, tenant);
      await expect(store.create("Person", { id: "q", team: "nobody" }, tenant)).rejects.toThrow(ReferenceConstraintError);
      if (shape.multitenancy) {
        await expect(store.create("Person", { id: "r", team: "t" }, { tenantId: "b" })).rejects.toThrow(ReferenceConstraintError);
      }
      await expect(store.delete("Team", "t", tenant)).rejects.toThrow(ReferenceConstraintError);
    } finally {
      await client.query("DROP SCHEMA IF EXISTS generated_schema CASCADE");
      await client.end();
    }
  });

  it("refuses a reference that its key's type cannot hold as one that points at nothing", async () => {
    const client = new Client({ connectionString, options: "-c search_path=generated_types" });
    await client.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS generated_types CASCADE; CREATE SCHEMA generated_types");
      const model = compile({
        kerangka: "0.1",
        app: "types",
        entities: { Team: { fields: { id: "uuid!" } }, Person: { fields: { id: "string!", team: "ref(Team)" } } },
      } as never);
      const store = new PostgresStore({ kir: model, executor: client as unknown as PostgresExecutor });
      await store.initSchema();
      await expect(store.create("Person", { id: "p", team: "nobody" })).rejects.toThrow(ReferenceConstraintError);
      expect(await store.get("Team", "nobody")).toBeNull();
      expect(await store.delete("Team", "nobody")).toBe(false);
    } finally {
      await client.query("DROP SCHEMA IF EXISTS generated_types CASCADE");
      await client.end();
    }
  });
});
