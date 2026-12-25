import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { MemoryScheduler, MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer, type ServerOptions } from "../src/server.js";

const POLICIES = {
  bill: {
    on: "OrderPlaced",
    when: "event.data.total > 0",
    run: "Invoice.create",
    with: { id: "concat('inv-', event.data.order)", order: "event.data.order", total: "event.data.total", reason: "an order" },
  },
  settle: { on: "InvoicePaid", run: "Order.settle", target: "event.data.order", with: { by: "event.data.invoice" } },
};

/** An order is placed, its invoice is made, the invoice is paid, and the order is settled. */
const model = (policies: Record<string, object> = POLICIES, rest: Record<string, unknown> = {}) =>
  compile({
    kerangka: "0.1",
    app: "shop",
    roles: ["clerk", "system"],
    entities: {
      Order: {
        fields: { id: "string!", total: "int = 0", status: "enum(draft, placed, settled)! = draft", settledBy: "string", visits: "int = 0" },
        workflow: {
          field: "status",
          initial: "draft",
          transitions: {
            place: { from: "draft", to: "placed", then: [{ emit: "OrderPlaced", data: { order: "id", total: "total" } }] },
          },
        },
        actions: {
          settle: { input: { by: "string" }, when: "status == 'placed'", do: [{ set: { status: "'settled'", settledBy: "input.by" } }] },
          visit: { do: [{ set: { visits: "visits + 1" } }, { emit: "OrderVisited", data: { order: "id" } }] },
          audit: { roles: ["clerk"], do: [{ set: { settledBy: "'clerk'" } }] },
        },
      },
      Invoice: {
        fields: { id: "string!", order: "string!", total: "int! >= 1", note: "string", paid: "bool = false" },
        actions: {
          create: {
            roles: ["system"],
            input: { reason: "string" },
            do: [{ set: { note: "concat('for ', input.reason)" } }, { emit: "InvoiceMade", data: { invoice: "id" } }],
          },
          pay: { do: [{ set: { paid: true } }, { emit: "InvoicePaid", data: { invoice: "id", order: "order" } }] },
        },
      },
    },
    events: { OrderPlaced: {}, OrderVisited: {}, InvoiceMade: {}, InvoicePaid: {} },
    policies,
    ...rest,
  } as never);

type Kir = ReturnType<typeof model>;
type Body = Record<string, unknown>;

const servers: KerangkaServer[] = [];
const start = async (kir: Kir, options: ServerOptions = {}) => {
  const server = new KerangkaServer(kir, {
    port: 0,
    store: new MemoryStore(undefined, declaredStoreRules(kir)),
    enablePolicies: true,
    quiet: true,
    ...options,
  });
  servers.push(server);
  await server.start();
  return server;
};
const post = async (server: KerangkaServer, url: string, body: Body = {}, headers: Record<string, string> = {}) => {
  const response = await fetch(`http://localhost:${server.port}${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-actor-id": "ana", "x-actor-roles": "clerk", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Body };
};
/** Runs what is due until nothing is, and says how many jobs that were. */
const settle = async (...running: KerangkaServer[]) => {
  for (let jobs = 0; ; ) {
    const done = (await Promise.all(running.map((server) => server.runner.tick()))).reduce((sum, n) => sum + n);
    if (done === 0) return jobs;
    jobs += done;
  }
};
const all = async (store: StorePort, entity: string) => (await store.find<Body>(entity, {}, { limit: 100 })).items;
const said = () => vi.mocked(console.warn).mock.calls.map((call) => String(call[0]));

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

describe.each<[string, (kir: Kir) => Pick<ServerOptions, "store" | "scheduler">]>([
  ["memory", (kir) => ({ store: new MemoryStore(undefined, declaredStoreRules(kir)) })],
  ["memory with a scheduler of its own", (kir) => ({
    store: new MemoryStore(undefined, declaredStoreRules(kir)),
    scheduler: new MemoryScheduler(),
  })],
  ["SQLite", (kir) => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return { store };
  }],
])("the policies of a model over %s", (_, make) => {
  const setup = async (policies?: Record<string, object>, count = 1) => {
    const kir = model(policies);
    const options = make(kir);
    const started: KerangkaServer[] = [];
    for (let n = 0; n < count; n++) started.push(await start(kir, options));
    return { servers: started, server: started[0]!, store: options.store as StorePort };
  };

  it("create a record with the action that the model declares, and run an action on another", async () => {
    const { server, store } = await setup();
    await store.create("Order", { id: "o1", total: 5, status: "draft" });
    expect((await post(server, "/api/order/o1/actions/place")).status).toBe(200);
    expect(await all(store, "Invoice")).toEqual([]);

    expect(await settle(server)).toBe(1);
    expect(await store.get("Invoice", "inv-o1")).toMatchObject({ order: "o1", total: 5, note: "for an order" });

    expect((await post(server, "/api/invoice/inv-o1/actions/pay")).status).toBe(200);
    expect(await settle(server)).toBe(1);
    expect(await store.get("Order", "o1")).toMatchObject({ status: "settled", settledBy: "inv-o1" });
  });

  it("react to what a reaction emits, a new record included", async () => {
    const { server, store } = await setup({
      ...POLICIES,
      pay: { on: "InvoiceMade", run: "Invoice.pay", target: "event.data.invoice" },
    });
    await store.create("Order", { id: "o1", total: 5, status: "draft" });
    await post(server, "/api/order/o1/actions/place");
    expect(await settle(server)).toBe(3);
    expect(await store.get("Order", "o1")).toMatchObject({ status: "settled" });
  });

  it("run once however many servers there are", async () => {
    const { servers: both, server, store } = await setup(
      { visit: { on: "OrderPlaced", run: "Order.visit", target: "event.data.order" } },
      2
    );
    for (let n = 0; n < 20; n++) await store.create("Order", { id: `o${n}`, total: 1, status: "draft", visits: 0 });
    for (let n = 0; n < 20; n++) await post(server, `/api/order/o${n}/actions/place`);
    expect(await settle(...both)).toBe(20);
    expect((await all(store, "Order")).map((order) => order.visits)).toEqual(Array(20).fill(1));
  });

  it("leave out an event that their condition does not hold for", async () => {
    const { server, store } = await setup();
    await store.create("Order", { id: "o1", total: 0, status: "draft" });
    await post(server, "/api/order/o1/actions/place");
    expect(await settle(server)).toBe(0);
    expect(await all(store, "Invoice")).toEqual([]);
  });

  it("make one record of an event, also with a key of the server's", async () => {
    const { with: values, ...bill } = POLICIES.bill;
    const { id: _id, ...rest } = values;
    const { server, store } = await setup({ bill: { ...bill, with: rest } });
    await store.create("Order", { id: "o1", total: 5, status: "draft" });
    const { body } = await post(server, "/api/order/o1/actions/place");
    // The scheduler is given the event a second time.
    const event = (body.events as never[])[0];
    const policies = (server as unknown as { policies: { reactionsTo: Function; plan: Function } }).policies;
    for (const reaction of policies.reactionsTo([event], undefined, 0)) await policies.plan(reaction);
    expect(await settle(server)).toBe(1);
    expect(await all(store, "Invoice")).toEqual([expect.objectContaining({ id: expect.stringMatching(/^invoice_\w{32}$/), order: "o1" })]);
  });
});

describe("the policies of a model", () => {
  it("bill and reserve in the commerce example", async () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples/commerce/kerangka.json");
    const server = await start(compile(fs.readFileSync(file, "utf8"), { sourcePath: file }));
    const customerId = "0b9b7e0e-6b1a-4c39-9d5e-0a8f0c1c2d3e";
    const order = { orderNumber: "ORD-1", customerId, lines: [{ sku: "tea", qty: 2, price: "100.50" }] };
    const customer = { "x-actor-roles": "customer" };
    expect((await post(server, "/api/order", order, customer)).status).toBe(201);
    expect((await post(server, "/api/order/ORD-1/actions/place", {}, customer)).status).toBe(200);
    expect(await settle(server)).toBe(2);
    expect(await all(server.store, "Invoice")).toEqual([
      expect.objectContaining({ invoiceNumber: "INV-ORD-1", orderId: "ORD-1", customerId, status: "issued", createdBy: "system" }),
    ]);
    expect(Number((await all(server.store, "Invoice"))[0]!.amountDue)).toBe(201);
    expect(await all(server.store, "StockReservation")).toEqual([
      expect.objectContaining({ id: "res-ORD-1", orderId: "ORD-1", status: "active" }),
    ]);
  });

  it("react to an MCP call and to a schedule as well", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-28T00:59:00Z"), toFake: ["Date"] });
    try {
      const server = await start(
        model(POLICIES, { schedules: { nightly: { cron: "0 1 * * *", run: "Order.place", for: "status == 'draft'" } } })
      );
      await server.store.create("Order", { id: "o1", total: 5, status: "draft" });
      const call = await post(server, "/api/mcp/call", {
        name: "transition_order_place",
        arguments: { id: "o1", roles: ["clerk"], actorId: "bot" },
      });
      expect(JSON.stringify(call.body)).toContain("executed successfully");
      await settle(server);
      expect((await all(server.store, "Invoice")).map(({ id }) => id)).toEqual(["inv-o1"]);

      await server.store.create("Order", { id: "o2", total: 7, status: "draft" });
      vi.setSystemTime(Date.parse("2026-09-28T01:00:00Z"));
      await settle(server);
      expect((await all(server.store, "Invoice")).map(({ id }) => id)).toEqual(["inv-o1", "inv-o2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stay in the tenant of the event", async () => {
    const other = { on: "OrderPlaced", run: "Order.visit", target: "o2" };
    const kir = model({ ...POLICIES, other }, { multitenancy: { strategy: "discriminator", field: "orgId" } });
    const server = await start(kir);
    const order = { total: 5, status: "draft", visits: 0 };
    await server.store.create("Order", { ...order, id: "o1", orgId: "one" }, { tenantId: "one" });
    await server.store.create("Order", { ...order, id: "o2", orgId: "two" }, { tenantId: "two" });
    await post(server, "/api/order/o1/actions/place", {}, { "x-tenant-id": "one" });
    expect(await settle(server)).toBe(2);
    expect(await server.store.get("Invoice", "inv-o1", { tenantId: "one" })).toMatchObject({ orgId: "one" });
    expect(await server.store.get("Invoice", "inv-o1", { tenantId: "two" })).toBeFalsy();
    expect(await server.store.get("Order", "o2", { tenantId: "two" })).toMatchObject({ visits: 0 });
  });

  it("touch no tenant's record for an event of none", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const kir = compile({
      kerangka: "0.1",
      app: "desk",
      roles: ["system"],
      entities: {
        Bell: { fields: { id: "string!" }, actions: { ring: { do: [{ emit: "Rung", data: {} }] } } },
        Task: { fields: { id: "string!", tenantId: "string", done: "bool = false" }, actions: { finish: { do: [{ set: { done: true } }] } } },
      },
      events: { Rung: {} },
      policies: { finish: { on: "Rung", run: "Task.finish", target: "t1" } },
    } as never);
    const server = await start(kir, { quiet: false });
    await server.store.create("Bell", { id: "b1" });
    await server.store.create("Task", { id: "t1", tenantId: "one", done: false }, { tenantId: "one" });
    expect((await post(server, "/api/bell/b1/actions/ring")).status).toBe(200);
    await settle(server);
    expect(await server.store.get("Task", "t1", { tenantId: "one" })).toMatchObject({ done: false });
    expect(said()).toEqual([expect.stringContaining("TENANT_REQUIRED")]);
  });

  it("are stored with the change they react to, or neither is", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await start(model());
    await server.store.create("Order", { id: "o1", total: 5, status: "draft" });
    const add = vi.spyOn(server.store, "enqueueTimer").mockRejectedValueOnce(new Error("disk is full"));
    expect((await post(server, "/api/order/o1/actions/place")).status).toBe(500);
    expect(await server.store.get("Order", "o1")).toMatchObject({ status: "draft" });

    expect((await post(server, "/api/order/o1/actions/place")).status).toBe(200);
    expect(add).toHaveBeenCalledTimes(2);
    await settle(server);
    expect(await all(server.store, "Invoice")).toHaveLength(1);
  });

  it("try again what failed, and not what was done", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-28T12:00:00Z"), toFake: ["Date"] });
    try {
      const server = await start(model());
      await server.store.create("Order", { id: "o1", total: 5, status: "draft" });
      await post(server, "/api/order/o1/actions/place");
      const create = vi.spyOn(server.store, "create").mockRejectedValueOnce(new Error("disk is full"));
      await settle(server);
      expect(await all(server.store, "Invoice")).toEqual([]);
      vi.setSystemTime(Date.parse("2026-09-28T12:00:02Z"));
      expect(await settle(server)).toBe(1);
      expect(create).toHaveBeenCalledTimes(2);
      expect(await all(server.store, "Invoice")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("that cannot react", () => {
    const place = async (policies: Record<string, object>, order: Body = {}) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const server = await start(model(policies), { quiet: false });
      await server.store.create("Order", { id: "o1", total: 5, status: "draft", visits: 0, ...order });
      expect((await post(server, "/api/order/o1/actions/place")).status).toBe(200);
      const jobs = await settle(server);
      return { server, jobs };
    };

    it.each([
      ["what the model refuses", { run: "Order.audit", target: "event.data.order" }, 1, "'Order.audit' was due on 'o1' and is refused"],
      ["a record that does not hold", { run: "Invoice.create", with: { order: "event.data.order", total: 0 } }, 1, "is refused: INPUT_INVALID: total"],
      ["a name that no field has", { run: "Invoice.create", with: { order: "event.data.order", total: 1, totl: 2 } }, 1, "'totl' is not a field"],
      ["a guard that does not hold", { run: "Order.place", target: "event.data.order" }, 1, "is not done: Cannot transition 'place'"],
      ["a record that is not there", { run: "Order.settle", target: "o9" }, 1, "on 'o9' and is not done: There is no such record."],
      ["no record at all", { run: "Order.settle" }, 0, "its `target` names no Order to run 'Order.settle' on"],
      ["what the model does not have", { run: "Parcel.send", target: "event.data.order" }, 0, "the model has no 'Parcel.send'"],
    ])("say so once: %s", async (_, policy, jobs, why) => {
      const done = await place({ p: { on: "OrderPlaced", ...policy } });
      expect(done.jobs).toBe(jobs);
      expect(said()).toEqual([expect.stringContaining(why)]);
      expect(said()[0]).toContain("The policy 'p'");
      expect(await all(done.server.store, "Invoice")).toEqual([]);
    });

    it("stop where they go round in a circle", async () => {
      const { server, jobs } = await place({
        first: { on: "OrderPlaced", run: "Order.visit", target: "event.data.order" },
        again: { on: "OrderVisited", run: "Order.visit", target: "event.data.order" },
      });
      expect(jobs).toBe(16);
      expect(await server.store.get("Order", "o1")).toMatchObject({ visits: 16 });
      expect(said()).toEqual([expect.stringContaining("16 reactions led to it")]);
    });
  });

  describe("on a server that runs no jobs", () => {
    const run = async (options: ServerOptions) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      const server = await start(model(), { enablePolicies: undefined, quiet: false, ...options });
      await server.store.create("Order", { id: "o1", total: 5, status: "draft" });
      await post(server, "/api/order/o1/actions/place");
      return (await server.store.fetchDueTimers()).length;
    };

    it("say that nothing reacts, unless the host says who does", async () => {
      expect(await run({})).toBe(0);
      expect(said()).toEqual([expect.stringContaining("The model has policies")]);
    });

    it("leave the jobs to another one", async () => {
      expect(await run({ enablePolicies: true })).toBe(1);
      expect(said()).toEqual([]);
    });

    it("leave the events to the host", async () => {
      expect(await run({ enablePolicies: false })).toBe(0);
      expect(said()).toEqual([]);
    });
  });

  it("react where the server runs what is due", async () => {
    const server = await start(model(), { enablePolicies: undefined, enableSchedulerRunner: true, runnerPollIntervalMs: 5 });
    await server.store.create("Order", { id: "o1", total: 5, status: "draft" });
    await post(server, "/api/order/o1/actions/place");
    await vi.waitFor(async () => expect(await all(server.store, "Invoice")).toHaveLength(1));
  });
});
