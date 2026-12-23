import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { DatabaseOutboxBus, StoreScheduler, Worker, type ScheduledJob } from "@kerangka/ports";
import { Pool } from "pg";
import { PostgresStore, type PostgresExecutor } from "../src/index.js";

/** Several servers on one real database, each with a pool of its own (ADR-0059). */
const connectionString = process.env.KERANGKA_POSTGRES_URL;
const SCHEMA = "shared_work";
const kir = compile({ kerangka: "0.1", app: "shared", entities: { Order: { fields: { id: "string!" } } } } as never);

/** The tables as 0.2.0 made them. */
const TABLES_OF_0_2_0 = `
  CREATE TABLE _outbox (
    id VARCHAR(255) PRIMARY KEY, event_type VARCHAR(255) NOT NULL, payload JSONB NOT NULL, aggregate_id VARCHAR(255),
    aggregate_type VARCHAR(255), tenant_id VARCHAR(255), created_at TIMESTAMPTZ NOT NULL, dispatched_at TIMESTAMPTZ
  );
  CREATE TABLE _timers (
    id VARCHAR(255) PRIMARY KEY, target VARCHAR(255) NOT NULL, payload JSONB, trigger_at TIMESTAMPTZ NOT NULL,
    dispatched_at TIMESTAMPTZ
  );`;

describe.skipIf(!connectionString)("servers that share a PostgreSQL database", () => {
  const pools = [1, 2, 3].map(
    () => new Pool({ connectionString, max: 3, options: `-c search_path=${SCHEMA}`, allowExitOnIdle: true })
  );
  const [first] = pools as [Pool, Pool, Pool];
  // New stores for every test, so that none remembers what the tables of an earlier one had.
  const servers = () => pools.map((pool) => new PostgresStore({ kir, executor: pool as unknown as PostgresExecutor }));

  beforeEach(async () => void (await first.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`)));
  afterAll(async () => {
    await first.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await Promise.all(pools.map((pool) => pool.end()));
  });

  const indexes = async () =>
    (await first.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE '%pending' ORDER BY 1", [SCHEMA]))
      .rows.map(({ indexname }) => indexname as string);

  it("creates the tables however many servers start at once", async () => {
    await Promise.all([...servers(), ...servers(), ...servers()].map((store) => store.initSchema()));
    expect(await indexes()).toEqual(["_outbox_pending", "_timers_pending"]);
  });

  it("delivers each event once, also while they are published", async () => {
    const stores = servers();
    await stores[0]!.initSchema();
    const received: string[] = [];
    const buses = stores.map((store, index) => new DatabaseOutboxBus({ store, immediateDispatch: index === 0 }));
    for (const bus of buses) {
      bus.subscribe("*", async (_, metadata) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        received.push(metadata!.id!);
      });
    }
    let publishing = true;
    const polling = buses.map(async (bus) => {
      while (publishing || (await stores[0]!.fetchPendingOutbox(1)).length > 0) await bus.pollAndDispatch(7);
    });
    await Promise.all(Array.from({ length: 200 }, (_, n) => buses[n % 3]!.publish("E", { n }, { id: `e${n}` })));
    publishing = false;
    await Promise.all(polling);
    expect(new Set(received).size).toBe(200);
    expect(received).toHaveLength(200);
  });

  it("runs each due job once", async () => {
    const stores = servers();
    await stores[0]!.initSchema();
    const schedulers = stores.map((store) => new StoreScheduler(store));
    for (let n = 0; n < 150; n++) await schedulers[0]!.scheduleAt("job", new Date(0), { n }, { id: `t${n}` });
    const ran: string[] = [];
    const run = async (scheduler: StoreScheduler) => {
      const source = {
        claim: (claim: Worker["claim"]) => scheduler.claimDueJobs(claim),
        done: (id: string) => scheduler.markDispatched(id),
        release: (id: string, owner: string) => scheduler.releaseJob(id, owner),
      };
      const worker = new Worker();
      while (await worker.run<ScheduledJob>(source, async (job) => void ran.push(job.id), (err) => { throw err; }));
    };
    await Promise.all(schedulers.map(run));
    expect(new Set(ran).size).toBe(150);
    expect(ran).toHaveLength(150);
  });

  it("does not wait for a message that another transaction is taking", async () => {
    const [one, two] = servers();
    await one!.initSchema();
    for (const id of ["a", "b"]) await one!.enqueueOutbox({ id, eventType: "E", payload: {} });
    await one!.transaction(async (tx) => {
      expect(await tx.claimOutbox!({ owner: "one", leaseMs: 60_000 }, 1)).toHaveLength(1);
      expect((await two!.claimOutbox({ owner: "two", leaseMs: 60_000 })).map(({ id }) => id)).toEqual(["b"]);
    });
  });

  it("takes over the tables of 0.2.0 and what they hold, on several servers at once", async () => {
    await first.query(TABLES_OF_0_2_0);
    await first.query("INSERT INTO _outbox VALUES ('old', 'E', '{\"n\": 1}', NULL, NULL, NULL, now())");
    await first.query("INSERT INTO _timers VALUES ('old', 'Order.close', '{}', now())");
    // Nobody calls initSchema: a server that migrates its database itself does not.
    const claimed = await Promise.all(servers().flatMap((store, index) => {
      const claim = { owner: `s${index}`, leaseMs: 60_000 };
      return [store.claimOutbox(claim), store.claimDueTimers(claim)];
    }));
    expect(claimed.flat().map(({ id }) => id)).toEqual(["old", "old"]);
    expect(await indexes()).toEqual(["_outbox_pending", "_timers_pending"]);
  });

  it("takes them over again when the transaction that did is rolled back", async () => {
    await first.query(TABLES_OF_0_2_0);
    const [store] = servers();
    const claim = { owner: "one", leaseMs: 60_000 };
    await expect(store!.transaction(async (tx) => {
      await tx.enqueueOutbox({ id: "a", eventType: "E", payload: {} }, claim);
      throw new Error("Abort transaction");
    })).rejects.toThrow("Abort transaction");
    await store!.enqueueOutbox({ id: "b", eventType: "E", payload: {} }, claim);
    expect((await store!.fetchPendingOutbox()).map(({ id }) => id)).toEqual(["b"]);
  });

  it("starts while a transaction holds the tables, when they are up to date", async () => {
    const [one, two] = servers();
    await one!.initSchema();
    await one!.transaction(async (tx) => {
      await tx.enqueueOutbox({ id: "a", eventType: "E", payload: {} });
      await two!.initInternalTables();
    });
  });

  it("finds what is pending by its index, however much was dispatched", async () => {
    const [store] = servers();
    await store!.initSchema();
    await first.query(`INSERT INTO _outbox (id, event_type, payload, created_at, dispatched_at)
      SELECT n, 'E', '{}', now(), CASE WHEN n > 20 THEN now() END FROM generate_series(1, 20000) AS n; ANALYZE _outbox`);
    const { rows } = await first.query("EXPLAIN SELECT id FROM _outbox WHERE dispatched_at IS NULL ORDER BY created_at LIMIT 10");
    expect(JSON.stringify(rows)).toContain("_outbox_pending");
  });
});
