/**
 * StorePort conformance of the D1 adapter, run against a D1-shaped executor on Node SQLite.
 * The same shared kit covers MemoryStore, SqliteStore and PostgresStore.
 * Acceptance: U45, U36 (store port parity).
 */

import { compile } from "@kerangka/compiler";
import { DatabaseOutboxBus, StoreScheduler } from "@kerangka/ports";
import { createBusTestKit, createSchedulerTestKit, createStoreTestKit, storeTestKitModel } from "@kerangka/ports/test-kits";
import { D1Store } from "../src/index.js";
import { FakeD1Database } from "./fake-d1.js";

createStoreTestKit("D1Store tables", () => new D1Store({ d1: new FakeD1Database() }), { withoutModel: true });

createStoreTestKit("D1Store tables with a model", async () => {
  const store = new D1Store({ d1: new FakeD1Database(), kir: compile(storeTestKitModel as never) });
  await store.initSchema();
  return store;
});

createStoreTestKit("D1Store json with a model", async () => {
  const store = new D1Store({
    d1: new FakeD1Database(),
    kir: compile(storeTestKitModel as never),
    layout: "json",
  });
  await store.initSchema();
  return store;
});

createSchedulerTestKit("StoreScheduler over D1", async () => {
  return new StoreScheduler(new D1Store({ d1: new FakeD1Database() }));
});

createBusTestKit("DatabaseOutboxBus over D1", () => {
  return new DatabaseOutboxBus({ store: new D1Store({ d1: new FakeD1Database() }) });
});
