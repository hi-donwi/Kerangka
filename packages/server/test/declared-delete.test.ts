import { afterEach, describe, expect, it, vi } from "vitest";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/server.js";

/**
 * An action called `delete` is the delete of its entity, by whichever way it is asked for (ADR-0064).
 * Asked for by its name, by a caller or by a job, it answered with success and the record stayed.
 */
const kir = compile({
  kerangka: "0.1",
  app: "drafts",
  roles: ["clerk", "manager", "system"],
  entities: {
    Draft: {
      fields: { id: "string!", state: "enum(open, sent)! = open", tenantId: "string" },
      permissions: { read: ["clerk"], create: ["clerk"], delete: ["manager", "system"] },
      actions: {
        delete: {
          when: "state == 'open'",
          do: [{ create: { entity: "Trace", values: { id: "concat('t-', id)", draft: "id" } } }],
          emit: ["DraftDeleted"],
        },
      },
    },
    /** What an action of this entity made. */
    Trace: { fields: { id: "string!", draft: "string!", tenantId: "string" } },
    /** Its `delete` keeps the record, and marks it. */
    Letter: {
      fields: { id: "string!", gone: "bool = false" },
      actions: { delete: { do: [{ if: "gone == false", then: [{ set: { gone: true } }] }] } },
    },
    /** Only a manager may delete one, and no job. */
    Deed: { fields: { id: "string!" }, permissions: { delete: ["manager"] }, actions: { delete: { when: "id != ''" } } },
    /** A step of its workflow has the name. */
    Case: {
      fields: { id: "string!", state: "enum(open, dropped)! = open" },
      workflow: { field: "state", initial: "open", transitions: { delete: { from: "open", to: "dropped" } } },
    },
  },
  events: { DraftDeleted: {} },
} as never);

type Ask = (entity: string, id: string, role: string, tenant?: string) => Promise<{ ok: boolean; said: string }>;
type Host = { store: StorePort; ask: Ask; told: () => unknown[] };

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const stores: Record<string, () => StorePort> = {
  memory: () => new MemoryStore(undefined, declaredStoreRules(kir)),
  SQLite: () => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return store;
  },
};

const node = async (store: StorePort) => {
  const server = new KerangkaServer(kir, { port: 0, store, quiet: true });
  await server.start();
  stops.push(() => server.stop());
  const told = vi.spyOn(server as never as { broadcastChange: (entity: string, change: object) => void }, "broadcastChange");
  return { server, told: () => told.mock.calls.map(([entity, change]) => [entity, change]) };
};
const headersOf = (role: string, tenant?: string) => ({
  "content-type": "application/json",
  "x-actor-id": "ana",
  "x-actor-roles": role,
  ...(tenant ? { "x-tenant-id": tenant } : {}),
});
const byRoute = (request: (path: string, init: RequestInit) => Response | Promise<Response>, path: string): Ask =>
  async (entity, id, role, tenant) => {
    const url = path.replace("{entity}", entity.toLowerCase()).replace("{id}", id);
    const answer = await request(url, { method: "POST", headers: headersOf(role, tenant), body: "{}" });
    return { ok: answer.ok, said: await answer.text() };
  };
const byTool = (request: (path: string, init: RequestInit) => Response | Promise<Response>): Ask =>
  async (entity, id, role, tenant) => {
    const args = { id, actorId: "ana", roles: [role], ...(tenant ? { tenantId: tenant } : {}) };
    const body = JSON.stringify({ name: `action_${entity.toLowerCase()}_delete`, arguments: args });
    const answer = await request("/api/mcp/call", { method: "POST", headers: headersOf(role, tenant), body });
    const { isError, content } = (await answer.json()) as { isError?: boolean; content: Array<{ text: string }> };
    return { ok: !isError, said: content[0]!.text };
  };

const ways: Record<string, (store: StorePort) => Promise<Host>> = {
  "a route of KerangkaServer": async (store) => {
    const { server, told } = await node(store);
    return { store, told, ask: byRoute((path, init) => fetch(`http://localhost:${server.port}${path}`, init), "/api/{entity}/{id}/actions/delete") };
  },
  "a tool of KerangkaServer": async (store) => {
    const { server, told } = await node(store);
    return { store, told, ask: byTool((path, init) => fetch(`http://localhost:${server.port}${path}`, init)) };
  },
  "a route of the Hono adapter": async (store) => {
    const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
    return { store, told: () => [], ask: byRoute((path, init) => app.request(path, init), "/api/{entity}/{id}/actions/delete") };
  },
  "a tool of the Hono adapter": async (store) => {
    const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
    return { store, told: () => [], ask: byTool((path, init) => app.request(path, init)) };
  },
};

describe.each(Object.keys(stores))("an action called delete, over %s", (kind) => {
  describe.each(Object.keys(ways))("asked for by %s", (way) => {
    const open = () => ways[way]!(stores[kind]!());

    it("deletes the record, with what its statements make, and tells who watches", async () => {
      const { store, ask, told } = await open();
      await store.create("Draft", { id: "d-1", state: "open", tenantId: "acme" }, { tenantId: "acme" });
      expect((await ask("Draft", "d-1", "manager", "globex")).ok).toBe(false);
      expect(await store.get("Draft", "d-1")).toMatchObject({ id: "d-1" });
      const answer = await ask("Draft", "d-1", "manager", "acme");
      expect(answer).toMatchObject({ ok: true });
      if (way.startsWith("a tool")) expect(answer.said).toBe("Deleted Draft 'd-1'.");
      else expect(JSON.parse(answer.said)).toMatchObject({ record: { id: "d-1" }, events: [{ type: expect.stringContaining("DraftDeleted") }] });
      expect((await store.find("Draft", {}, { includeSoftDeleted: true })).items).toEqual([]);
      expect(await store.get("Trace", "t-d-1", { tenantId: "acme" })).toMatchObject({ draft: "d-1" });
      if (way.endsWith("KerangkaServer")) expect(told()).toContainEqual(["Draft", { operation: "delete", id: "d-1", tenantId: "acme" }]);
    });

    it("holds the permission to delete, and the guard", async () => {
      const { store, ask } = await open();
      await store.create("Draft", { id: "d-1", state: "open", tenantId: "acme" });
      await store.create("Draft", { id: "d-2", state: "sent", tenantId: "acme" });
      expect((await ask("Draft", "d-1", "clerk", "acme")).said).toContain("PERMISSION_DENIED");
      expect((await ask("Draft", "d-2", "manager", "acme")).said).toMatch(/guard/i);
      expect((await store.find("Draft")).total).toBe(2);
      expect((await store.find("Trace")).total).toBe(0);
    });

    it("leaves a record that the action itself changes", async () => {
      const { store, ask } = await open();
      await store.create("Letter", { id: "l-1", gone: false });
      expect(await ask("Letter", "l-1", "clerk")).toMatchObject({ ok: true });
      expect(await store.get("Letter", "l-1")).toMatchObject({ gone: true });
    });
  });

  it("deletes the record that a job names, by the same rules", async () => {
    const store = stores[kind]!();
    const { server, told } = await node(store);
    const job = (entity: string, id: string) => {
      const tenantId = entity === "Draft" ? "acme" : undefined;
      return server.executeScheduledJob({ id: `j-${id}`, name: "clean", payload: {}, action: `${entity}.delete`, target: id, tenantId });
    };
    await store.create("Draft", { id: "d-1", state: "open", tenantId: "acme" });
    await store.create("Draft", { id: "d-2", state: "sent", tenantId: "acme" });
    await store.create("Letter", { id: "l-1", gone: false });
    await store.create("Case", { id: "c-1", state: "open" });
    await store.create("Deed", { id: "p-1" });
    const records = [["Draft", "d-1"], ["Draft", "d-2"], ["Letter", "l-1"], ["Case", "c-1"], ["Deed", "p-1"]] as const;
    for (const [entity, id] of records) await job(entity, id);
    expect((await store.find<{ id: string }>("Draft")).items.map(({ id }) => id)).toEqual(["d-2"]);
    expect((await store.find<{ draft: string }>("Trace")).items.map(({ draft }) => draft)).toEqual(["d-1"]);
    expect(await store.get("Letter", "l-1")).toMatchObject({ gone: true });
    expect(await store.get("Case", "c-1")).toMatchObject({ state: "dropped" });
    expect(await store.get("Deed", "p-1")).toMatchObject({ id: "p-1" });
    expect(told()).toContainEqual(["Draft", { operation: "delete", id: "d-1", tenantId: "acme" }]);
  });
});
