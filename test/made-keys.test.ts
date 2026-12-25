import { describe, expect, it, vi } from "vitest";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import type { KerangkaServer } from "@kerangka/server";
import { hosts, withServer } from "./hosts.js";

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

const stores: Record<string, (kir: Kir) => StorePort> = {
  memory: (kir) => new MemoryStore(undefined, declaredStoreRules(kir)),
  SQLite: (kir) => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return store;
  },
};

describe.each(hosts)("a record that %s gives a key", (_, host) => {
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

describe.each(hosts)("a key of a named type on %s", (_, host) => {
  it("is made as a value of what the type is based on", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "shop",
      types: { OrderId: "uuid" },
      entities: { Order: { fields: { id: "OrderId", note: "string" } } },
    } as never);
    return host(kir, new MemoryStore(), async (send) => {
      const made = await send("POST", "/api/Order", { note: "a" });
      expect([made.status, made.body.id]).toEqual([201, expect.stringMatching(UUID)]);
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
    }, { enablePolicies: true });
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
    }, { enablePolicies: true, quiet: false });
    const said = warn.mock.calls.map(([text]) => String(text)).join("\n");
    vi.restoreAllMocks();
    expect(said).toContain("The policy 'note' does not react to 'OrderPlaced': the key of Log is a number");
    expect(said).toContain("The schedule 'daily' does not run: the key of Log is a number");
  });
});
