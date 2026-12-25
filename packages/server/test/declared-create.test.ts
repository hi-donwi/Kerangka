import { afterEach, describe, expect, it } from "vitest";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/server.js";

/**
 * What a model declares about `create`, `update` and `delete` holds by whichever way they are asked
 * for, and what a `create` statement makes is stored (ADR-0064).
 */
const kir = compile({
  kerangka: "0.1",
  app: "shop",
  roles: ["clerk", "manager", "system"],
  entities: {
    Order: {
      fields: { id: "string!", total: "int = 0", status: "enum(draft, placed)! = draft" },
      workflow: {
        field: "status",
        initial: "draft",
        transitions: {
          place: { from: "draft", to: "placed", then: [{ create: { entity: "Note", values: { code: "id", total: "total" } } }] },
        },
      },
      actions: {
        note: { do: [{ create: { entity: "Note", values: { id: "'n-1'", code: "id" } } }] },
        noteTwice: {
          do: [
            { set: { total: "total + 1" } },
            { create: { entity: "Note", values: { code: "concat(id, '-a')" } } },
            { create: { entity: "Note", values: { code: "'taken'" } } },
          ],
        },
        file: { do: [{ create: { entity: "Paper", values: { id: "concat('p-', id)", order: "id" } } }] },
        list: { do: [{ create: { entity: "Entry", values: { order: "id" } } }] },
        smuggle: { do: [{ create: { entity: "Paper", values: { id: "'p-x'", order: "id", tenantId: "'globex'" } } }] },
      },
    },
    /** Nobody may create one by hand, which says nothing about the actions that make one. */
    Note: {
      fields: {
        id: "string",
        code: "string! unique",
        total: "int = 7",
        state: "enum(open, done)! = open",
        madeBy: "string = actor.id",
      },
      permissions: { create: [] },
    },
    Paper: { fields: { id: "string!", order: "string!", tenantId: "string!" }, readFilter: "tenantId == actor.tenantId" },
    Entry: { fields: { id: "string", order: "string!", tenantId: "string" }, readFilter: "tenantId == actor.tenantId" },
    Invoice: {
      fields: { id: "string!", order: "string!", total: "int = 1", note: "string" },
      actions: {
        create: {
          roles: ["system", "manager"],
          input: { reason: "string" },
          when: "total > 0",
          do: [
            { set: { note: "concat('for ', input.reason)" } },
            { create: { entity: "Note", values: { code: "concat('of ', id)" } } },
          ],
          emit: ["InvoiceMade"],
        },
      },
    },
    /** Its permission and its action each name who may create one, and only a manager is in both. */
    Refund: {
      fields: { id: "string!" },
      permissions: { create: ["clerk", "manager"] },
      actions: { create: { roles: ["manager", "system"] } },
    },
    Ledger: {
      fields: { id: "string!", title: "string", closed: "bool = false" },
      actions: {
        update: { roles: ["manager"], input: { title: "string" }, when: "closed == false && input.title != 'secret'" },
        delete: { roles: ["manager"], when: "closed == true" },
      },
    },
  },
  events: { InvoiceMade: {} },
} as never);

type Body = Record<string, unknown>;
type Answer = { status: number; body: Body };
type Ask = (method: string, path: string, options?: { role?: string; tenant?: string; body?: Body }) => Promise<Answer>;

const servers: KerangkaServer[] = [];
const serve = async (store: StorePort) => {
  const server = new KerangkaServer(kir, { port: 0, store, quiet: true });
  servers.push(server);
  await server.start();
  return server;
};
const requestOf = ({ role = "clerk", tenant, body }: NonNullable<Parameters<Ask>[2]>) => ({
  headers: {
    "content-type": "application/json",
    "x-actor-id": "ana",
    ...(role ? { "x-actor-roles": role } : {}),
    ...(tenant ? { "x-tenant-id": tenant } : {}),
  },
  body: body ? JSON.stringify(body) : undefined,
});
const answerOf = async (response: Response): Promise<Answer> => {
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Body) : {} };
};

const hosts: Record<string, (store: StorePort) => Promise<Ask>> = {
  KerangkaServer: async (store) => {
    const server = await serve(store);
    return async (method, path, options = {}) =>
      answerOf(await fetch(`http://localhost:${server.port}${path}`, { method, ...requestOf(options) }));
  },
  Hono: async (store) => {
    const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
    return async (method, path, options = {}) => answerOf(await app.request(path, { method, ...requestOf(options) }));
  },
};
const stores: Record<string, () => StorePort> = {
  memory: () => new MemoryStore(undefined, declaredStoreRules(kir)),
  SQLite: () => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return store;
  },
};
const all = async (store: StorePort, entity: string, tenantId?: string) =>
  (await store.find<Body>(entity, {}, { limit: 100, ...(tenantId ? { tenantId } : {}) })).items;

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

describe.each(Object.keys(hosts).flatMap((host) => Object.keys(stores).map((store) => [host, store] as const)))(
  "%s over %s",
  (host, kind) => {
    const setup = async () => {
      const store = stores[kind]!();
      return { store, ask: await hosts[host]!(store) };
    };

    describe("a create that the model declares", () => {
      it("is refused to who has none of its roles, and stores nothing", async () => {
        const { store, ask } = await setup();
        for (const role of ["clerk", ""]) {
          const refused = await ask("POST", "/api/Invoice", { role, body: { id: "i-1", order: "o-1", reason: "x" } });
          expect(refused).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED" } });
        }
        expect(await all(store, "Invoice")).toEqual([]);
      });

      it("runs whole: its input, its statements and what they make", async () => {
        const { store, ask } = await setup();
        const made = await ask("POST", "/api/Invoice", { role: "manager", body: { id: "i-1", order: "o-1", reason: "work" } });
        expect(made).toMatchObject({ status: 201, body: { id: "i-1", total: 1, note: "for work" } });
        expect(made.body).not.toHaveProperty("reason");
        expect(await store.get("Invoice", "i-1")).toMatchObject({ note: "for work" });
        expect(await all(store, "Note")).toEqual([expect.objectContaining({ code: "of i-1", madeBy: "ana" })]);
      });

      it("holds its guard, on the record with its defaults", async () => {
        const { store, ask } = await setup();
        const refused = await ask("POST", "/api/Invoice", { role: "manager", body: { id: "i-1", order: "o-1", total: 0 } });
        expect(refused).toMatchObject({ status: 422, body: { code: "GUARD_FAILED" } });
        expect(await all(store, "Invoice")).toEqual([]);
        expect(await all(store, "Note")).toEqual([]);
      });

      it("asks for its roles and for the permission", async () => {
        const { ask } = await setup();
        expect((await ask("POST", "/api/Refund", { role: "clerk", body: { id: "r-1" } })).status).toBe(403);
        expect((await ask("POST", "/api/Refund", { role: "system", body: { id: "r-1" } })).status).toBe(403);
        expect((await ask("POST", "/api/Refund", { role: "manager", body: { id: "r-1" } })).status).toBe(201);
      });
    });

    it("an update and a delete that the model declares ask for their roles and their guard", async () => {
      const { store, ask } = await setup();
      await store.create("Ledger", { id: "l-1", title: "May", closed: false });
      const put = (role: string, title: string) => ask("PUT", "/api/Ledger/l-1", { role, body: { title } });
      expect(await put("clerk", "June")).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED" } });
      expect(await put("manager", "secret")).toMatchObject({ status: 422, body: { code: "GUARD_FAILED" } });
      expect(await store.get("Ledger", "l-1")).toMatchObject({ title: "May" });
      expect((await put("manager", "June")).status).toBe(200);

      const remove = (role: string) => ask("DELETE", "/api/Ledger/l-1", { role });
      expect(await remove("clerk")).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED" } });
      expect(await remove("manager")).toMatchObject({ status: 422, body: { code: "GUARD_FAILED" } });
      expect(await store.get("Ledger", "l-1")).not.toBeNull();
      await store.update("Ledger", "l-1", { id: "l-1", title: "June", closed: true });
      expect((await put("manager", "July")).status).toBe(422);
      expect((await remove("manager")).status).toBe(204);
      expect(await store.get("Ledger", "l-1")).toBeNull();
    });

    describe("a create statement", () => {
      it("stores the record that an action makes, with its defaults, whoever may create one by hand", async () => {
        const { store, ask } = await setup();
        await store.create("Order", { id: "o-1", total: 5, status: "draft" });
        expect((await ask("POST", "/api/Note", { body: { code: "x" } })).status).toBe(403);
        expect((await ask("POST", "/api/Order/o-1/actions/note")).status).toBe(200);
        expect(await store.get("Note", "n-1")).toMatchObject({ code: "o-1", total: 7, state: "open", madeBy: "ana" });
      });

      it("stores the record that a transition makes, with a key of the host's", async () => {
        const { store, ask } = await setup();
        await store.create("Order", { id: "o-1", total: 5, status: "draft" });
        const path = host === "Hono" ? "/api/Order/o-1/transitions/place" : "/api/Order/o-1/actions/place";
        expect((await ask("POST", path)).status).toBe(200);
        expect(await store.get("Order", "o-1")).toMatchObject({ status: "placed" });
        const notes = await all(store, "Note");
        expect(notes).toEqual([expect.objectContaining({ code: "o-1", total: 5 })]);
        expect(await store.get("Note", String(notes[0]!.id))).toMatchObject({ code: "o-1" });
      });

      it("stores all that a run makes, or nothing", async () => {
        const { store, ask } = await setup();
        await store.create("Order", { id: "o-1", total: 5, status: "draft" });
        await store.create("Note", { id: "n-0", code: "taken", total: 0, state: "open" });
        expect(await ask("POST", "/api/Order/o-1/actions/noteTwice")).toMatchObject({ status: 409, body: { code: "NOT_UNIQUE" } });
        expect(await store.get("Order", "o-1")).toMatchObject({ total: 5 });
        expect((await all(store, "Note")).map((note) => note.id)).toEqual(["n-0"]);
      });

      it("stores a record in the tenant of the run, and in no other", async () => {
        const { store, ask } = await setup();
        await store.create("Order", { id: "o-1", total: 5, status: "draft" }, { tenantId: "acme" });
        expect((await ask("POST", "/api/Order/o-1/actions/file", { tenant: "acme" })).status).toBe(200);
        expect(await store.get("Paper", "p-o-1", { tenantId: "acme" })).toMatchObject({ order: "o-1", tenantId: "acme" });

        const smuggled = await ask("POST", "/api/Order/o-1/actions/smuggle", { tenant: "acme" });
        expect(smuggled).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED" } });
        expect(await all(store, "Paper", "globex")).toEqual([]);
      });

      it("refuses a record of a tenant to a run that has none", async () => {
        const { store, ask } = await setup();
        await store.create("Order", { id: "o-1", total: 5, status: "draft" });
        const refused = await ask("POST", "/api/Order/o-1/actions/list");
        expect(refused).toMatchObject({ status: 403, body: { code: "TENANT_REQUIRED" } });
        expect(await all(store, "Entry")).toEqual([]);
        // Where the entity requires the tenant, the record breaks its own rules before that.
        expect((await ask("POST", "/api/Order/o-1/actions/file")).status).toBe(422);
        expect(await all(store, "Paper")).toEqual([]);
      });
    });
  }
);

describe("the MCP tools", () => {
  const setup = async () => {
    const store = stores.memory!();
    const server = await serve(store);
    const call = async (name: string, args: Body) => {
      const { headers } = requestOf({ role: (args.roles as string[] | undefined)?.join(",") ?? "" });
      const body = JSON.stringify({ name, arguments: args });
      const { body: answer } = await answerOf(await fetch(`http://localhost:${server.port}/api/mcp/call`, { method: "POST", headers, body }));
      return answer as { isError?: boolean; content: { text: string }[] };
    };
    return { store, call };
  };

  it("hold a declared create and update to their roles and their guard", async () => {
    const { store, call } = await setup();
    const invoice = { id: "i-1", order: "o-1", reason: "work" };
    const refused = await call("create_invoice", { ...invoice, roles: ["clerk"] });
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("PERMISSION_DENIED") }] });
    expect((await call("create_invoice", { ...invoice, total: 0, roles: ["manager"] })).isError).toBe(true);
    expect(await all(store, "Invoice")).toEqual([]);
    expect((await call("create_invoice", { ...invoice, roles: ["manager"] })).isError).toBeFalsy();
    expect(await store.get("Invoice", "i-1")).toMatchObject({ note: "for work" });
    expect(await all(store, "Note")).toHaveLength(1);

    await store.create("Ledger", { id: "l-1", title: "May", closed: false });
    const update = (title: string, role: string) => call("update_ledger", { id: "l-1", patch: { title }, roles: [role] });
    expect((await update("June", "clerk")).isError).toBe(true);
    expect((await update("secret", "manager")).isError).toBe(true);
    expect((await update("June", "manager")).isError).toBeFalsy();
  });

  it("store what an action makes", async () => {
    const { store, call } = await setup();
    await store.create("Order", { id: "o-1", total: 5, status: "draft" });
    expect((await call("action_order_note", { id: "o-1", roles: ["clerk"] })).isError).toBeFalsy();
    expect(await store.get("Note", "n-1")).toMatchObject({ code: "o-1", state: "open" });
  });
});

it("tells who watches of the records that a run makes", async () => {
  const store = stores.memory!();
  const server = await serve(store);
  await store.create("Order", { id: "o-1", total: 5, status: "draft" });
  const url = `http://localhost:${server.port}`;
  const { headers } = requestOf({});
  const stream = await fetch(`${url}/api/Note/events`, { headers: { ...headers, accept: "text/event-stream" } });
  const reader = stream.body!.getReader();
  await fetch(`${url}/api/Order/o-1/actions/note`, { method: "POST", headers });
  let seen = "";
  while (!seen.includes("n-1")) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += new TextDecoder().decode(value);
  }
  await reader.cancel();
  expect(seen).toContain('"operation":"create"');
});
