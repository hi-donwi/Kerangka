import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, diffDatabaseSchema } from "@kerangka/compiler";
import { Pool } from "pg";
import { PostgresQueryBuilder } from "../src/query-builder.js";
import { PostgresStore, type PostgresExecutor } from "../src/index.js";

/** The indexes a model declares, on a real database and for the statements the store sends (ADR-0060). */
const connectionString = process.env.KERANGKA_POSTGRES_URL;
const SCHEMA = "declared_indexes";
const modelWith = (indexes: unknown[]) => compile({
  kerangka: "0.1",
  app: "shop",
  multitenancy: { strategy: "discriminator" },
  entities: { Order: { indexes, fields: { id: "string!", status: "enum(open, paid)!", customer: "string!", dueDate: "date" } } },
} as never);

describe.skipIf(!connectionString)("the declared indexes of a PostgreSQL database", () => {
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${SCHEMA}` });
  const none = modelWith([]);
  const some = modelWith(["customer", ["status", "-dueDate"]]);
  const names = async () =>
    (await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname ~ '_[0-9a-f]{8}$' ORDER BY 1", [SCHEMA]))
      .rows.map(({ indexname }) => indexname as string);

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    await new PostgresStore({ kir: none, executor: pool as unknown as PostgresExecutor }).initSchema();
    await pool.query(`INSERT INTO "order" (tenant_id, id, status, customer, due_date)
      SELECT 'a', n::text, CASE WHEN n % 50 = 0 THEN 'open' ELSE 'paid' END, 'c' || n % 1000, date '2020-01-01' + n % 500
      FROM generate_series(1, 20000) AS n; ANALYZE "order"`);
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it("are built by a migration, found by the schema, used by lists, and dropped again", async () => {
    await pool.query(diffDatabaseSchema(none, some).sql);
    const built = await names();
    expect(built).toHaveLength(2);
    await new PostgresStore({ kir: some, executor: pool as unknown as PostgresExecutor }).initSchema();
    expect(await names()).toEqual(built);

    const builder = new PostgresQueryBuilder(some);
    const planOf = async (field: string, value: string, sort?: Record<string, "asc" | "desc">) => {
      const { dataQuery } = builder.buildFind("Order", undefined, {
        tenantId: "a", where: ["==", ["get", field], value], sort, limit: 20, exactPage: { limit: 20, offset: 0 },
      });
      return JSON.stringify((await pool.query(`EXPLAIN ${dataQuery.sql}`, dataQuery.values)).rows);
    };
    expect(await planOf("customer", "c7")).toContain("idx_order_customer_");
    expect(await planOf("status", "open", { dueDate: "desc" })).toContain("idx_order_status_due_date_");

    await pool.query(diffDatabaseSchema(some, none).sql);
    expect(await names()).toEqual([]);
  });
});
