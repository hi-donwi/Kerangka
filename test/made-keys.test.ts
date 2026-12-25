import { describe, expect, it, vi } from "vitest";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "@kerangka/server";

/**
 * A record that comes without a key gets one, and that key is a value of the type the model gives
 * it. One of another type is refused by the first update, which sends the whole record back.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const model = (type: string) =>
  compile({
    kerangka: "0.1",
    app: "shop",
    entities: {
      Order: {
        fields: { id: type, note: "string" },
        actions: {
          place: { do: [{ emit: "OrderPlaced", data: { order: "id" } }] },
          split: { do: [{ create: { entity: "Part", values: { note: "note" } } }] },
        },
      },
      Part: { fields: { id: type, note: "string" } },
      Log: { fields: { id: type, note: "string" }, actions: { create: { do: [{ set: { note: "'made'" } }] } } },
    },
    events: { OrderPlaced: {} },
    policies: { note: { on: "OrderPlaced", run: "Log.create" } },
    schedules: { daily: { cron: "0 1 * * *", run: "Log.create" } },
  } as never);

type Kir = ReturnType<typeof model>;
type Body = Record<string, any>;
type Send = (method: string, path: string, body?: Body) => Promise<{ status: number; body: Body }>;

const stores: Record<string, (kir: Kir) => StorePort> = {
  memory: (kir) => new MemoryStore(undefined, declaredStoreRules(kir)),
  SQLite: (kir) => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return store;
  },
};

const headers = { "content-type": "application/json" };

async function withServer(kir: Kir, store: StorePort, test: (send: Send, server: KerangkaServer) => Promise<void>, quiet = true) {
  const server = new KerangkaServer(kir, { port: 0, store, quiet, enablePolicies: true });
  await server.start();
  try {
    await test(async (method, path, body) => {
      const res = await fetch(`http://localhost:${server.port}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: (await res.json()) as Body };
    }, server);
  } finally {
    await server.stop();
  }
}

async function withHono(kir: Kir, store: StorePort, test: (send: Send) => Promise<void>) {
  const app = createKerangkaHonoApp(kir, { store });
  await test(async (method, path, body) => {
    const res = await app.request(path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as Body };
  });
}

const hosts = { "the server": withServer, "the Hono adapter": withHono };

describe.each(Object.entries(hosts))("a record that %s gives a key", (_, host) => {
  it.each([
    ["uuid", "memory", UUID],
    ["uuid", "SQLite", UUID],
    ["string", "memory", /./],
    ["string", "SQLite", /./],
    ["int", "memory", /^\d+$/],
  ])("can be updated where the key is a %s, over %s", async (type, kind, shape) => {
    const kir = model(type);
    const store = stores[kind]!(kir);
    await host(kir, store, async (send) => {
      expect((await send("POST", "/api/Order", { note: "a" })).status).toBe(201);
      expect((await send("POST", "/api/mcp/call", { name: "create_order", arguments: { note: "b" } })).status).toBe(200);
      expect((await send("POST", "/api/Log", {})).status).toBe(201);
      const { items: orders } = await store.find<Body>("Order");
      expect((await send("POST", `/api/Order/${orders[0]!.id}/actions/split`, {})).status).toBe(200);

      const { items: parts } = await store.find<Body>("Part");
      const { items: logs } = await store.find<Body>("Log");
      expect([orders.length, parts.length, logs.length]).toEqual([2, 1, 1]);
      for (const [entity, records] of Object.entries({ Order: orders, Part: parts, Log: logs })) {
        for (const { id } of records) {
          expect(String(id)).toMatch(shape);
          const read = await send("GET", `/api/${entity}/${id}`);
          const written = await send("PUT", `/api/${entity}/${id}`, { ...read.body, note: "changed" });
          expect([entity, written.status, written.body.note]).toEqual([entity, 200, "changed"]);
        }
      }
    });
  });
});

describe("a record that a policy or a schedule creates", () => {
  const settle = async (server: KerangkaServer, at?: string) => {
    while ((await server.runner.tick(at)) > 0);
  };

  it.each(["uuid", "string"])("has a key of its type, the same one when it is tried again: %s", async (type) => {
    const kir = model(type);
    await withServer(kir, stores.memory!(kir), async (send, server) => {
      const { body } = await send("POST", "/api/Order", {});
      expect((await send("POST", `/api/Order/${body.id}/actions/place`, {})).status).toBe(200);
      await settle(server);
      const logs = await server.store.find<Body>("Log");
      expect(logs.items).toHaveLength(1);
      expect(logs.items[0]!.id).toMatch(type === "uuid" ? UUID : /^log_/);

      await settle(server, "2099-01-01T00:59:00.000Z");
      await settle(server, "2099-01-01T01:00:00.000Z");
      const { items } = await server.store.find<Body>("Log");
      expect(items.length).toBeGreaterThan(1);
      for (const { id } of items) expect(id).toMatch(type === "uuid" ? UUID : /^log_/);
    });
  });

  it("is refused with the reason where the key is a number that nobody gave", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const kir = model("int");
    await withServer(kir, stores.memory!(kir), async (send, server) => {
      const { body } = await send("POST", "/api/Order", {});
      await send("POST", `/api/Order/${body.id}/actions/place`, {});
      await settle(server);
      await settle(server, "2099-01-01T00:59:00.000Z");
      await settle(server, "2099-01-01T01:00:00.000Z");
      expect((await server.store.find("Log")).items).toEqual([]);
    }, false);
    const said = warn.mock.calls.map(([text]) => String(text)).join("\n");
    vi.restoreAllMocks();
    expect(said).toContain("The policy 'note' does not react to 'OrderPlaced': the key of Log is a number");
    expect(said).toContain("The schedule 'daily' does not run: the key of Log is a number");
  });
});
