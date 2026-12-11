import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CloudEvent } from "@kerangka/engine-ts";
import { Client } from "pg";
import { openPostgresSessionStore, type OpenPostgresSessionStoreResult } from "../src/index.js";

const connectionString = process.env.KERANGKA_POSTGRES_URL;
const describePostgres = connectionString ? describe : describe.skip;

const sessionTables = [
  "_session_claims",
  "_session_effects",
  "_session_outbox",
  "_session_records",
  "_session_meta",
];
const dropSessionTables = `DROP TABLE IF EXISTS ${sessionTables.join(", ")} CASCADE`;

describePostgres("node-postgres session integration", () => {
  let admin: Client;
  let first: OpenPostgresSessionStoreResult;
  let second: OpenPostgresSessionStoreResult;

  beforeAll(async () => {
    admin = new Client({ connectionString });
    await admin.connect();
    await admin.query(dropSessionTables);
    first = await openPostgresSessionStore({ connectionString: connectionString!, workerId: "worker-a" });
    second = await openPostgresSessionStore({ connectionString: connectionString!, workerId: "worker-b" });
  });

  afterAll(async () => {
    await first?.close();
    await second?.close();
    if (admin) {
      await admin.query(dropSessionTables);
      await admin.end();
    }
  });

  it("serializes transactions and leases an event to one host until expiry", async () => {
    await first.store.applyEffects("Order", [], [{
      id: "session-integration-event",
      type: "orders.created",
      source: "kerangka://integration",
      subject: "order-1",
      specversion: "1.0",
      time: "2026-12-11T00:00:00.000Z",
      datacontenttype: "application/json",
      data: {},
    } as CloudEvent]);

    expect((await first.store.pending()).map((entry) => entry.id)).toEqual(["session-integration-event"]);
    expect(await second.store.pending()).toEqual([]);
    expect(await second.store.ack("session-integration-event")).toBeNull();

    await admin.query(
      "UPDATE _session_outbox SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
      ["session-integration-event"],
    );
    expect((await second.store.pending()).map((entry) => entry.id)).toEqual(["session-integration-event"]);
    expect((await second.store.ack("session-integration-event"))?.state).toBe("delivered");
    expect(await first.store.pending()).toEqual([]);
  });
});
