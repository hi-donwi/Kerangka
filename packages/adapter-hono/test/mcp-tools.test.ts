import { describe, expect, it, vi } from "vitest";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile, declaredStoreRules, generateMcpTools } from "@kerangka/compiler";
import { MemoryStore, VersionConflictError, type StorePort } from "@kerangka/ports";
import { createKerangkaHonoApp, type KerangkaHonoOptions } from "../src/hono-app.js";

/** The tools that the adapter lists do what they say, by the rules of its routes, and store it. */
const kir = compile({
  kerangka: "0.1",
  app: "desk",
  roles: ["clerk", "manager"],
  entities: {
    Ticket: {
      fields: { id: "string!", title: "string!", visits: "int = 0", status: "enum(open, sent_back)! = open" },
      permissions: { create: ["clerk", "manager"], read: ["clerk", "manager"], update: ["clerk"], delete: ["manager"] },
      workflow: { field: "status", initial: "open", transitions: { send_back: { from: "open", to: "sent_back" } } },
      actions: {
        add_some: {
          roles: ["clerk"],
          input: { by: "int!" },
          do: [{ set: { visits: "visits + input.by" } }, { emit: "ticket.visited" }],
        },
      },
    },
    Ledger: {
      fields: { id: "string!", closed: "bool = false" },
      actions: { delete: { when: "closed == true" } },
    },
    Paper: {
      fields: { id: "string!", tenantId: "string!", text: "string" },
      readFilter: "tenantId == actor.tenantId",
      actions: { stamp: { do: [{ set: { text: "'stamped'" } }] } },
    },
    Diary: { fields: { id: "string!", owner: "string!" }, readFilter: "owner == actor.id" },
    Folder: {
      fields: { id: "string!", name: "string! unique" },
      actions: { create: { do: [{ create: { entity: "Sheet", values: { folder: "id" } } }] } },
    },
    Sheet: { fields: { folder: "ref(Folder)!" } },
  },
} as never);

type Body = Record<string, unknown>;

const clerk = { id: "ana", roles: ["clerk"], tenantId: "acme" };
const manager = { id: "budi", roles: ["manager"], tenantId: "acme" };

/** Who wrote a record last: each store has its own name for it. */
const writer = (record: Body | null) => record?.updatedBy ?? record?.updated_by;

const stores: Record<string, () => StorePort> = {
  memory: () => new MemoryStore(undefined, declaredStoreRules(kir)),
  SQLite: () => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return store;
  },
};

describe.each(Object.keys(stores))("the MCP tools of the Hono adapter over %s", (kind) => {
  const setup = (actor: { id: string; roles: string[]; tenantId?: string } | null = clerk, options: KerangkaHonoOptions = {}) => {
    const store = stores[kind]!();
    const app = createKerangkaHonoApp(kir, { store, resolveContext: async () => actor, ...options });
    const send = (path: string, method: string, body?: unknown) =>
      app.request(path, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const call = async (name: string, args?: unknown) => {
      const res = await send("/api/mcp/call", "POST", { name, arguments: args });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      const { content, isError = false } = (await res.json()) as { content: [{ type: string; text: string }]; isError?: boolean };
      expect(content).toHaveLength(1);
      return { isError, text: content[0].text };
    };
    const list = async (args: Body) => (JSON.parse((await call("list_ticket", args)).text) as Body[]).map(({ id }) => id);
    return { store, send, call, list };
  };

  it("are all known by the name they are listed with", async () => {
    const { send, call } = setup(manager);
    const { tools } = (await (await send("/api/mcp/tools", "GET")).json()) as { tools: Array<{ name: string }> };
    expect(tools).toHaveLength(generateMcpTools(kir).length);
    for (const { name } of tools) expect((await call(name, { id: "none" })).text, name).not.toContain("not recognized");
    expect(await call("get_nothing", { id: "none" })).toEqual({ isError: true, text: "Error: NOT_FOUND: Tool 'get_nothing' is not recognized." });
  });

  it("create, read, change and delete a record", async () => {
    const { store, call } = setup({ ...clerk, roles: ["clerk", "manager"] });
    const created = await call("create_ticket", { id: "t-1", title: "Lamp" });
    expect(created).toMatchObject({ isError: false, text: expect.stringContaining("Created Ticket with ID 't-1'") });
    const stored = await store.get<Body>("Ticket", "t-1");
    expect(stored).toMatchObject({ title: "Lamp", visits: 0, status: "open" });
    expect(writer(stored)).toBe("ana");

    expect(JSON.parse((await call("get_ticket", { id: "t-1" })).text)).toMatchObject({ id: "t-1", title: "Lamp" });

    expect((await call("update_ticket", { id: "t-1", patch: { title: "Desk lamp" } })).text).toContain("Updated Ticket 't-1'");
    expect(await store.get("Ticket", "t-1")).toMatchObject({ title: "Desk lamp", version: 2 });

    expect(await call("delete_ticket", { id: "t-1" })).toEqual({ isError: false, text: "Deleted Ticket 't-1'." });
    expect(await store.get("Ticket", "t-1")).toBeNull();
    expect(await call("delete_ticket", { id: "t-1" })).toEqual({ isError: true, text: "Error: NOT_FOUND: Ticket with id 't-1' not found" });

    // No tool asks for the key of a new record.
    expect((await call("create_ticket", { title: "Desk" })).text).toMatch(/^Created Ticket with ID 'ticket_[0-9a-f-]{36}'/);
  });

  it("list by the filter, the order and the page that the tool describes", async () => {
    const { store, call, list } = setup();
    for (const [id, visits] of [["a", 2], ["b", 3], ["c", 1]] as const) {
      await store.create("Ticket", { id, title: id === "c" ? "Desk" : "Lamp", visits, status: "open" }, { tenantId: "acme" });
    }
    expect(await list({ sort: "visits:desc" })).toEqual(["b", "a", "c"]);
    expect(await list({ sort: "visits:desc", limit: 1, offset: 1 })).toEqual(["a"]);
    expect(await list({ sort: "visits:asc", filter: { title: "Lamp" } })).toEqual(["a", "b"]);
    expect(await list({ sort: null, filter: null, limit: null })).toHaveLength(3);
    expect((await call("list_ticket", { sort: "visits:up" })).text).toContain("INPUT_INVALID: The sort direction of 'visits'");
    expect((await call("list_ticket", { filter: { nope: 1 } })).text).toContain("UNKNOWN_FIELD: 'nope' is not a field");
    expect((await call("list_ticket", { limit: "many" })).text).toContain("INPUT_INVALID: 'limit' must be a whole number");
  });

  it("run an action and a transition, and send the events", async () => {
    const published: unknown[] = [];
    const bus = { publish: async (type: string, _data: unknown, meta: Body) => void published.push([type, meta.tenantId]), subscribe: () => () => {} };
    const { store, call } = setup(clerk, { bus: bus as never });
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });

    expect(await call("action_ticket_add_some", { id: "t-1", input: { by: 2 } })).toMatchObject({
      isError: false,
      text: expect.stringContaining("Action 'add_some' executed successfully on Ticket t-1"),
    });
    expect((await call("action_ticket_add_some", { id: "t-1", by: 3 })).isError).toBe(false);
    const stored = await store.get<Body>("Ticket", "t-1");
    expect(stored).toMatchObject({ visits: 5 });
    expect(writer(stored)).toBe("ana");
    expect(published).toEqual([["ticket.visited", "acme"], ["ticket.visited", "acme"]]);

    expect((await call("transition_ticket_send_back", { id: "t-1", reason: "torn" })).text).toContain("Transition 'send_back' executed");
    expect(await store.get("Ticket", "t-1")).toMatchObject({ status: "sent_back" });
    expect(await call("transition_ticket_send_back", { id: "t-1" })).toMatchObject({ isError: true, text: expect.stringContaining("INVALID_STATE_TRANSITION") });

    const wrong = await call("action_ticket_add_some", { id: "t-1", input: { by: "x" } });
    expect(wrong).toMatchObject({ isError: true, text: expect.stringContaining("Field 'by' must be a whole number") });
    expect(await store.get("Ticket", "t-1")).toMatchObject({ visits: 5 });
  });

  it("count each of the calls that arrive together", async () => {
    const { store, call } = setup();
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    await Promise.all(Array.from({ length: 8 }, () => call("action_ticket_add_some", { id: "t-1", input: { by: 1 } })));
    expect(await store.get("Ticket", "t-1")).toMatchObject({ visits: 8 });
  });

  it("store what the create action of the model makes, or nothing", async () => {
    const { store, call } = setup();
    expect((await call("create_folder", { name: "Taxes" })).isError).toBe(false);
    const { items: [folder] } = await store.find<Body>("Folder");
    expect((await store.find<Body>("Sheet")).items).toMatchObject([{ folder: folder!.id }]);
    expect((await call("create_folder", { name: "Taxes" })).text).toContain("NOT_UNIQUE");
    expect((await store.find("Sheet")).total).toBe(1);
  });

  it("hold a caller to the permissions and conditions of the model", async () => {
    const { store, call } = setup(manager);
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    await store.create("Ledger", { id: "l-1", closed: false });
    const before = await store.get("Ticket", "t-1");
    // Who calls is the caller of the request: an argument that names a role gives none.
    const claim = { id: "t-1", roles: ["clerk"], actorId: "ana" };
    for (const [name, args] of [
      ["update_ticket", { ...claim, patch: { title: "Mine" } }],
      ["action_ticket_add_some", { ...claim, input: { by: 1 } }],
    ] as const) {
      expect(await call(name, args), name).toMatchObject({ isError: true, text: expect.stringContaining("PERMISSION_DENIED") });
    }
    expect((await call("delete_ledger", { id: "l-1" })).isError).toBe(true);
    expect(await store.get("Ledger", "l-1")).toMatchObject({ closed: false });

    const nobody = createKerangkaHonoApp(kir, { store, resolveContext: async () => null });
    for (const [name, args] of [
      ["list_ticket", {}],
      ["get_ticket", { id: "t-1" }],
      ["create_ticket", { id: "t-2", title: "Desk", roles: ["clerk"] }],
      ["update_ticket", { id: "t-1", patch: { title: "Mine" } }],
      ["delete_ticket", { id: "t-1" }],
    ] as const) {
      const res = await nobody.request("/api/mcp/call", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, arguments: args }),
      });
      expect(await res.json(), name).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("PERMISSION_DENIED") }] });
    }
    expect(await store.get("Ticket", "t-1")).toEqual(before);
    expect((await store.find("Ticket")).total).toBe(1);
  });

  it("stay within the tenant of the caller", async () => {
    const { store, call } = setup();
    await store.create("Paper", { id: "p-1", tenantId: "acme", text: "ours" }, { tenantId: "acme" });
    await store.create("Paper", { id: "p-2", tenantId: "other", text: "theirs" }, { tenantId: "other" });
    const listed = JSON.parse((await call("list_paper")).text) as Body[];
    expect(listed.map(({ id }) => id)).toEqual(["p-1"]);
    for (const [name, args] of [["get_paper", {}], ["update_paper", { patch: { text: "x" } }], ["delete_paper", {}]] as const) {
      expect(await call(name, { id: "p-2", tenantId: "other", ...args }), name).toMatchObject({ isError: true, text: expect.stringContaining("NOT_FOUND") });
    }
    expect((await call("create_paper", { id: "p-3", tenantId: "other" })).isError).toBe(true);
    expect((await call("create_paper", { id: "p-4" })).isError).toBe(false);
    expect(await store.get("Paper", "p-4", { tenantId: "acme" })).toMatchObject({ tenantId: "acme" });
    expect(await store.get("Paper", "p-2", { tenantId: "other" })).toMatchObject({ text: "theirs" });

    const { call: unscoped } = setup({ id: "ana", roles: ["clerk"] });
    for (const name of ["create_paper", "update_paper", "delete_paper", "action_paper_stamp"]) {
      expect((await unscoped(name, { id: "p-1" })).text, name).toContain("TENANT_REQUIRED");
    }
  });

  it("show a caller the records that the read filter shows", async () => {
    const { store, call } = setup();
    for (const owner of ["ana", "budi"]) await store.create("Diary", { id: `d-${owner}`, owner }, { tenantId: "acme" });
    const find = vi.spyOn(store, "find");
    const listed = JSON.parse((await call("list_diary", { filter: {} })).text) as Body[];
    expect(listed.map(({ id }) => id)).toEqual(["d-ana"]);
    for (const [, , asked] of find.mock.calls) expect(asked).toMatchObject({ tenantId: "acme" });
    expect((await call("get_diary", { id: "d-budi" })).text).toContain("PERMISSION_DENIED");
  });

  it("say in the result what is wrong with a call", async () => {
    const { call, send } = setup();
    expect((await call("create_ticket", {})).text).toMatch(/INPUT_INVALID.*title/);
    expect((await call("get_ticket")).text).toContain("needs the 'id' of the Ticket");
    expect((await call("get_ticket", "t-1")).text).toContain("'arguments' must be an object");
    expect((await call("update_ticket", { id: "t-1", patch: ["title"] })).text).toContain("'patch' must be an object");
    for (const name of [undefined, "", 5]) {
      const res = await send("/api/mcp/call", "POST", { name });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Body).code).toBe("INPUT_INVALID");
    }
  });

  it("tell a caller nothing of a fault, and an operator what it was", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { store, call } = setup();
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    vi.spyOn(store, "get").mockRejectedValue(new Error("postgres://user:secret@db"));
    expect(await call("get_ticket", { id: "t-1" })).toEqual({ isError: true, text: "Error: INTERNAL_ERROR: The request could not be completed." });
    expect(String(logged.mock.calls[0]?.[1])).toContain("secret");
    logged.mockRestore();

    const other = setup();
    await other.store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    vi.spyOn(other.store, "update").mockRejectedValue(new VersionConflictError("Ticket", "t-1", 1, 2));
    expect((await other.call("update_ticket", { id: "t-1", patch: { title: "Desk" } })).text).toContain("VERSION_CONFLICT");
  });

  it("leave `Entity.operation` what it was: a run on the record of the call, which stores nothing", async () => {
    const { store, send } = setup();
    await store.create("Ticket", { id: "t-1", title: "Lamp", visits: 0, status: "open" });
    const record = { id: "t-1", title: "Lamp", visits: 4, status: "open" };
    const res = await send("/api/mcp/call", "POST", { name: "Ticket.add_some", arguments: { by: 2, record } });
    expect(await res.json()).toMatchObject({ ok: true, record: { visits: 6 } });
    expect(await store.get("Ticket", "t-1")).toMatchObject({ visits: 0 });
    expect((await send("/api/mcp/call", "POST", { name: "Nothing.add_some" })).status).toBe(404);
  });
});
