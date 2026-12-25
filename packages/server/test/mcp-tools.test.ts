import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile, declaredStoreRules, generateMcpTools } from "@kerangka/compiler";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/server.js";

/** The tools that a server lists do what they say, by the rules of the routes, and who watches a list is told. */
const kir = compile({
  kerangka: "0.1",
  app: "desk",
  roles: ["clerk", "manager"],
  entities: {
    Ticket: {
      fields: { id: "string!", title: "string!", owner: "string", visits: "int = 0", status: "enum(open, closed)! = open" },
      permissions: { delete: ["manager"] },
      workflow: { field: "status", initial: "open", transitions: { close: { from: "open", to: "closed" } } },
      actions: { visit: { do: [{ set: { visits: "visits + 1" } }] } },
    },
    Ledger: {
      fields: { id: "string!", closed: "bool = false" },
      actions: { delete: { roles: ["manager"], when: "closed == true" } },
    },
    Paper: { fields: { id: "string!", tenantId: "string!" }, readFilter: "tenantId == actor.tenantId" },
    Folder: { fields: { id: "string!" } },
    /** The name of this entity begins with that of another, and all of them hold an underscore. */
    Ticket_Item: {
      fields: { id: "string!", qty: "int = 0", note: "string", state: "enum(kept, sent_back)! = kept" },
      workflow: { field: "state", initial: "kept", transitions: { send_back: { from: "kept", to: "sent_back" } } },
      actions: {
        add_some: { input: { by: "int!", id: "string" }, do: [{ set: { qty: "qty + input.by", note: "input.id" } }] },
        quote: { input: { input: "json" }, do: [{ set: { note: "input.input.text" } }] },
      },
    },
    Sheet: { fields: { id: "string!", folder: "ref(Folder)!" } },
  },
} as never);

type Body = Record<string, unknown>;

const servers: KerangkaServer[] = [];
const streams: ReadableStreamDefaultReader<Uint8Array>[] = [];
afterEach(async () => {
  await Promise.all(streams.splice(0).map((reader) => reader.cancel()));
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

/** The headers that say who calls, from what a test names beside the arguments of a tool. */
const callerOf = ({ actorId, roles, tenantId }: Record<string, unknown>): Record<string, string> => ({
  "content-type": "application/json",
  ...(actorId ? { "x-actor-id": String(actorId) } : {}),
  ...(Array.isArray(roles) ? { "x-actor-roles": roles.join(",") } : {}),
  ...(tenantId ? { "x-tenant-id": String(tenantId) } : {}),
});

const stores: Record<string, () => StorePort> = {
  memory: () => new MemoryStore(undefined, declaredStoreRules(kir)),
  SQLite: () => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return store;
  },
};

describe.each(Object.keys(stores))("the MCP tools over %s", (kind) => {
  const setup = async () => {
    const store = stores[kind]!();
    const server = new KerangkaServer(kir, { port: 0, store, quiet: true });
    servers.push(server);
    await server.start();
    const url = `http://localhost:${server.port}`;
    const call = async (name: string, args: Body = {}) => {
      const response = await fetch(`${url}/api/mcp/call`, {
        method: "POST",
        headers: callerOf(args),
        body: JSON.stringify({ name, arguments: args }),
      });
      const { isError = false, content } = (await response.json()) as { isError?: boolean; content: { text: string }[] };
      return { isError, text: content[0]!.text };
    };
    /** Follows the changes of an entity. `next` gives them one by one, as they come. */
    const watch = async (entity: string, headers: Record<string, string> = {}) => {
      const stream = await fetch(`${url}/api/${entity}/events`, { headers: { accept: "text/event-stream", ...headers } });
      const reader = stream.body!.getReader();
      streams.push(reader);
      const decoder = new TextDecoder();
      let text = "";
      return async (): Promise<Body> => {
        for (;;) {
          const data = /^event: change\ndata: (.*)\n\n/m.exec(text);
          if (data) {
            text = text.slice(data.index + data[0].length);
            return JSON.parse(data[1]!) as Body;
          }
          const { done, value } = await reader.read();
          if (done) throw new Error("The stream ended.");
          text += decoder.decode(value);
        }
      };
    };
    return { store, call, watch };
  };

  it("are all known to the server that lists them", async () => {
    const { call } = await setup();
    const names = generateMcpTools(kir).map((tool) => tool.name);
    expect(names).toContain("delete_ticket");
    for (const name of names) expect((await call(name, { id: "none" })).text, name).not.toMatch(/not recognized|Unknown entity/);
  });

  it("run an action or a transition whose name holds an underscore", async () => {
    const { store, call } = await setup();
    await store.create("Ticket_Item", { id: "i-1", qty: 1, state: "kept" });
    expect(await call("action_ticket_item_add_some", { id: "i-1", input: { by: 2 } })).toMatchObject({ isError: false });
    expect(await call("transition_ticket_item_send_back", { id: "i-1" })).toMatchObject({ isError: false });
    expect(await store.get("Ticket_Item", "i-1")).toMatchObject({ qty: 3, state: "sent_back" });
    expect(await call("action_ticket_item_lose", { id: "i-1" })).toMatchObject({ isError: true });
    expect((await call("action_nothing_at_all", { id: "i-1" })).text).toContain("not recognized");
  });

  it("pass the input of an action as the tool describes it, and beside the id", async () => {
    const { store, call } = await setup();
    await store.create("Ticket_Item", { id: "i-1", qty: 0, state: "kept" });
    const add = (args: Body) => call("action_ticket_item_add_some", { id: "i-1", ...args });
    const { inputSchema } = generateMcpTools(kir).find(({ name }) => name === "action_ticket_item_add_some")!;
    expect(inputSchema.properties).toMatchObject({ input: { properties: { by: { type: "integer" } } } });
    // A field of the input can have the name of an argument of the tool.
    expect((await add({ input: { by: 2, id: "of the input" } })).isError).toBe(false);
    expect(await store.get("Ticket_Item", "i-1")).toMatchObject({ qty: 2, note: "of the input" });
    expect((await add({ by: 3 })).isError).toBe(false);
    expect((await store.get<Body>("Ticket_Item", "i-1"))!.qty).toBe(5);

    for (const [text, args] of [["beside", { input: { text: "beside" } }], ["within", { input: { input: { text: "within" } } }]] as const) {
      expect((await call("action_ticket_item_quote", { id: "i-1", ...args })).isError).toBe(false);
      expect((await store.get<Body>("Ticket_Item", "i-1"))!.note).toBe(text);
    }
  });

  it("list in the order that the tool describes", async () => {
    const { store, call } = await setup();
    for (const [id, visits] of [["a", 2], ["b", 3], ["c", 1]]) {
      await store.create("Ticket", { id, title: "Lamp", visits, status: "open" });
    }
    const list = async (args: Body) => (JSON.parse((await call("list_ticket", args)).text) as Body[]).map(({ id }) => id);
    expect(await list({ sort: "visits:desc" })).toEqual(["b", "a", "c"]);
    expect(await list({ sort: "visits:asc", limit: 2 })).toEqual(["c", "a"]);
    expect((await call("list_ticket", { sort: "nope:asc" })).text).toContain("'nope' is not a field");
  });

  it("delete a record", async () => {
    const { store, call } = await setup();
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    expect(await call("delete_ticket", { id: "t-1", roles: ["manager"] })).toEqual({ isError: false, text: "Deleted Ticket 't-1'." });
    expect(await store.get("Ticket", "t-1")).toBeNull();
    expect(await call("delete_ticket", { id: "t-1", roles: ["manager"] })).toMatchObject({
      isError: true,
      text: expect.stringContaining("not found"),
    });
    expect((await call("delete_ticket", { roles: ["manager"] })).isError).toBe(true);
  });

  it("delete nothing for who may not, or while the guard does not hold", async () => {
    const { store, call } = await setup();
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    for (const roles of [["clerk"], undefined]) {
      expect(await call("delete_ticket", { id: "t-1", roles })).toMatchObject({
        isError: true,
        text: expect.stringContaining("PERMISSION_DENIED"),
      });
    }
    expect(await store.get("Ticket", "t-1")).toMatchObject({ title: "Lamp" });

    await store.create("Ledger", { id: "l-1", closed: false });
    await store.create("Ledger", { id: "l-2", closed: true });
    expect(await call("delete_ledger", { id: "l-1", roles: ["manager"] })).toMatchObject({
      isError: true,
      text: expect.stringContaining("GUARD_FAILED"),
    });
    expect((await call("delete_ledger", { id: "l-2", roles: ["clerk"] })).isError).toBe(true);
    expect((await call("delete_ledger", { id: "l-2", roles: ["manager"] })).isError).toBe(false);
    expect((await store.find<Body>("Ledger", {}, {})).items).toEqual([expect.objectContaining({ id: "l-1" })]);
  });

  it("delete in the tenant of the call only", async () => {
    const { store, call } = await setup();
    await store.create("Paper", { id: "p-1", tenantId: "acme" }, { tenantId: "acme" });
    expect((await call("delete_paper", { id: "p-1" })).text).toContain("TENANT_REQUIRED");
    expect((await call("delete_paper", { id: "p-1", tenantId: "globex" })).text).toContain("not found");
    expect(await store.get("Paper", "p-1", { tenantId: "acme" })).toMatchObject({ id: "p-1" });
    const remove = vi.spyOn(store, "delete");
    expect((await call("delete_paper", { id: "p-1", tenantId: "acme", actorId: "ana" })).isError).toBe(false);
    expect(remove.mock.calls).toEqual([["Paper", "p-1", { tenantId: "acme", actor: { id: "ana" }, expectedVersion: 1 }]]);
    expect(await store.get("Paper", "p-1", { tenantId: "acme" })).toBeNull();
  });

  it.runIf(kind === "SQLite")("say why a record that others refer to stays", async () => {
    const { store, call } = await setup();
    await store.create("Folder", { id: "f-1" });
    await store.create("Sheet", { id: "s-1", folder: "f-1" });
    const kept = await call("delete_folder", { id: "f-1" });
    expect(kept.isError).toBe(true);
    expect(kept.text).toContain("Folder");
    expect(await store.get("Folder", "f-1")).toMatchObject({ id: "f-1" });
  });

  it("tell who watches of each change, and of no refusal", async () => {
    const { store, call, watch } = await setup();
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    const next = await watch("Ticket");
    const args = { id: "t-1", roles: ["manager"] };

    expect((await call("update_ticket", { ...args, patch: { title: "x", visits: "many" } })).isError).toBe(true);
    expect((await call("delete_ticket", { id: "t-1", roles: ["clerk"] })).isError).toBe(true);
    expect((await call("update_ticket", { ...args, patch: { title: "Desk lamp" } })).isError).toBe(false);
    expect(await next()).toMatchObject({ entity: "Ticket", operation: "update", id: "t-1" });
    expect((await call("action_ticket_visit", args)).isError).toBe(false);
    expect(await next()).toMatchObject({ operation: "action", action: "visit", id: "t-1" });
    expect((await call("transition_ticket_close", args)).isError).toBe(false);
    expect(await next()).toMatchObject({ operation: "action", action: "close", id: "t-1" });
    expect((await call("transition_ticket_close", args)).isError).toBe(true);
    expect((await call("delete_ticket", args)).isError).toBe(false);
    expect(await next()).toMatchObject({ operation: "delete", id: "t-1" });
  });

  it("tell a tenant of its own records only", async () => {
    const { store, call, watch } = await setup();
    for (const [id, tenantId] of [["p-1", "acme"], ["p-2", "globex"]] as const) {
      await store.create("Paper", { id, tenantId }, { tenantId });
    }
    const next = await watch("Paper", { "x-tenant-id": "globex", "x-actor-id": "ana" });
    expect((await call("delete_paper", { id: "p-1", tenantId: "acme" })).isError).toBe(false);
    expect((await call("delete_paper", { id: "p-2", tenantId: "globex" })).isError).toBe(false);
    expect(await next()).toMatchObject({ operation: "delete", id: "p-2" });
  });
});
