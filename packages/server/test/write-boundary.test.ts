/**
 * What a caller may set on a record (ADR-0056), on every surface that takes one: the Node server's
 * REST routes and MCP tools, and the Hono adapter, over the in-memory and the SQLite store.
 *
 * A create or an update stored every property it was sent. `PUT { "status": "approved" }` approved
 * a record without its transition, roles or guard; `{ "tenantId": "B" }` moved it to another
 * tenant; `{ "createdBy": "someone" }` signed it as someone else; and an unknown name became a
 * column.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, declaredStoreRules, STORE_OWNED_FIELDS } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { STORE_OWNED_PROPERTIES } from "@kerangka/engine-ts";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "write-boundary",
  roles: ["staff", "manager"],
  multitenancy: { strategy: "discriminator", field: "tenantId" },
  entities: {
    Leave: {
      fields: {
        title: "string!",
        days: "int = 1",
        cost: "decimal(12,2)",
        status: "enum(draft, submitted, approved) = draft",
      },
      permissions: { create: ["staff", "manager"], update: ["staff", "manager"], read: ["staff", "manager"] },
      workflow: {
        initial: "draft",
        transitions: {
          submit: { from: "draft", to: "submitted", roles: ["staff"] },
          approve: { from: "submitted", to: "approved", roles: ["manager"] },
        },
      },
    },
    Item: { key: "sku", fields: { sku: "string!", name: "string!" } },
  },
} as never);

type Call = (method: string, path: string, body?: unknown, who?: { tenant?: string; roles?: string; id?: string }) => Promise<Response>;

const headersOf = (who: { tenant?: string; roles?: string; id?: string }) => ({
  "Content-Type": "application/json",
  "X-Actor-Id": who.id ?? "u-1",
  "X-Actor-Roles": who.roles ?? "staff",
  ...(who.tenant === "" ? {} : { "X-Tenant-Id": who.tenant ?? "A" }),
});

const stores: Array<[string, () => StorePort]> = [
  ["memory", () => new MemoryStore(undefined, declaredStoreRules(kir))],
  [
    "sqlite",
    () => {
      const store = new SqliteStore({ kir });
      store.initSchema();
      return store;
    },
  ],
];

let nextPort = 4120;

const surfaces: Array<[string, (store: StorePort) => Promise<{ call: Call; stop: () => Promise<void> }>]> = [
  [
    "node server",
    async (store) => {
      const port = nextPort++;
      const server = new KerangkaServer(kir, { port, store, quiet: true });
      await server.start();
      return {
        call: (method, path, body, who = {}) =>
          fetch(`http://localhost:${port}${path}`, {
            method,
            headers: headersOf(who),
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        stop: () => server.stop(),
      };
    },
  ],
  [
    "hono adapter",
    async (store) => {
      const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
      return {
        call: async (method, path, body, who = {}) =>
          app.request(path, { method, headers: headersOf(who), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
        stop: async () => undefined,
      };
    },
  ],
];

const problem = async (res: Response) => (await res.json()) as { code: string; errors?: Array<{ field: string; code: string }> };

describe.each(surfaces.flatMap(([surface, open]) => stores.map(([name, store]) => [surface, name, open, store] as const)))(
  "%s over the %s store",
  (surface, _name, open, makeStore) => {
    let call: Call;
    let stop: () => Promise<void>;
    let store: StorePort;

    beforeAll(async () => {
      store = makeStore();
      ({ call, stop } = await open(store));
      expect((await call("POST", "/api/Leave", { id: "l-1", title: "One" })).status).toBe(201);
      expect((await call("POST", "/api/Item", { sku: "s-1", name: "Bolt" })).status).toBe(201);
    });
    afterAll(() => stop());

    it("does not let an update move the workflow's state", async () => {
      const res = await call("PUT", "/api/Leave/l-1", { status: "approved" });
      expect(res.status).toBe(422);
      expect(await problem(res)).toMatchObject({ code: "INPUT_INVALID", errors: [{ field: "status", code: "READ_ONLY_FIELD" }] });
      expect(await store.get("Leave", "l-1", { tenantId: "A" })).toMatchObject({ status: "draft" });
    });

    it("does not let a create start past the initial state", async () => {
      const res = await call("POST", "/api/Leave", { id: "l-x", title: "X", status: "approved" });
      expect(res.status).toBe(422);
      expect((await problem(res)).errors).toMatchObject([{ field: "status", code: "READ_ONLY_FIELD" }]);
      expect(await store.get("Leave", "l-x")).toBeNull();
      expect((await call("POST", "/api/Leave", { id: "l-2", title: "Two", status: "draft" })).status).toBe(201);
    });

    it("does not let a caller place a record in another tenant, or move it there", async () => {
      const created = await call("POST", "/api/Leave", { id: "l-b", title: "B", tenantId: "B" });
      expect(created.status).toBe(403);
      const moved = await call("PUT", "/api/Leave/l-1", { tenantId: "B" });
      expect(moved.status).toBe(403);
      expect((await problem(moved)).code).toBe("PERMISSION_DENIED");
      expect((await call("PUT", "/api/Leave/l-1", { tenant_id: "B" })).status).toBe(403);
      expect(await store.get("Leave", "l-1", { tenantId: "B" })).toBeNull();
    });

    it("refuses a write to a tenant's records that names no tenant", async () => {
      const anonymous = { tenant: "" };
      expect((await call("PUT", "/api/Leave/l-1", { title: "Taken" }, anonymous)).status).toBe(403);
      expect((await call("POST", "/api/Leave", { id: "l-n", title: "N" }, anonymous)).status).toBe(403);
      expect((await call("DELETE", "/api/Leave/l-1", undefined, anonymous)).status).toBe(403);
      expect(await store.get("Leave", "l-1", { tenantId: "A" })).not.toBeNull();
    });

    it("keeps for itself what the store records about a write", async () => {
      const forged = { createdBy: "boss", created_by: "boss", updatedBy: "boss", createdAt: "2001-01-01T00:00:00Z", deleted: true, version: 40 };
      const created = await call("POST", "/api/Leave", { id: "l-3", title: "Three", ...forged });
      expect(created.status).toBe(201);
      const updated = await call("PUT", "/api/Leave/l-3", { title: "Three b", ...forged });
      expect(updated.status).toBe(200);
      const text = JSON.stringify(await store.get("Leave", "l-3", { tenantId: "A" }));
      expect(text).not.toMatch(/boss|2001-01-01/);
      expect(text).toContain("u-1");
      expect((await call("GET", "/api/Leave/l-3")).status).toBe(200);
      expect(((await updated.json()) as { version?: number }).version ?? 0).toBeLessThan(40);
    });

    it("names a property the entity does not have, and stores nothing", async () => {
      const res = await call("PUT", "/api/Leave/l-1", { title: "Changed", evil_col: "1" });
      expect(res.status).toBe(422);
      expect((await problem(res)).errors).toMatchObject([{ field: "evil_col", code: "UNKNOWN_FIELD" }]);
      expect(await store.get("Leave", "l-1", { tenantId: "A" })).toMatchObject({ title: "One" });
      expect((await call("POST", "/api/Leave", { id: "l-u", title: "U", titel: "typo" })).status).toBe(422);
    });

    it("does not let an update change the key", async () => {
      const res = await call("PUT", "/api/Item/s-1", { sku: "s-2" });
      expect(res.status).toBe(422);
      expect((await problem(res)).errors).toMatchObject([{ field: "sku", code: "READ_ONLY_FIELD" }]);
      expect(await store.get("Item", "s-1", { tenantId: "A" })).toMatchObject({ sku: "s-1" });
    });

    it("accepts the whole record sent back with one change, before and after a transition", async () => {
      expect((await call("POST", "/api/Leave", { id: "l-4", title: "Four", cost: "12.50" })).status).toBe(201);
      for (const title of ["Four b", "Four c"]) {
        const read = (await (await call("GET", "/api/Leave/l-4")).json()) as Record<string, unknown>;
        const res = await call("PUT", "/api/Leave/l-4", { ...read, title });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ title });
        if (title === "Four b") {
          const run = await call("POST", `/api/Leave/l-4/${surface === "hono adapter" ? "transitions" : "actions"}/submit`, {});
          expect(run.status).toBe(200);
        }
      }
      expect(await store.get("Leave", "l-4", { tenantId: "A" })).toMatchObject({ status: "submitted" });
    });

    it("reads a tenant's own records back, by key and in a list", async () => {
      expect((await call("GET", "/api/Item/s-1")).status).toBe(200);
      expect((await call("GET", "/api/Item/s-1", undefined, { tenant: "B" })).status).toBe(404);
      const listed = (await (await call("GET", "/api/Item")).json()) as unknown[] | { items: unknown[] };
      expect(Array.isArray(listed) ? listed : listed.items).toMatchObject([{ sku: "s-1", tenantId: "A" }]);
    });

    it("answers a filter or a sort by an unknown name, or a page that is not a number, with 400", async () => {
      for (const query of [
        'id"=?or"id"is/**/not/**/null/**/or"id=zzz',
        "nope=1",
        "sort=nope",
        `sort=${encodeURIComponent('(select/**/1)"')}`,
        "limit=abc",
        "limit=-1",
        "offset=1.5",
      ]) {
        const res = await call("GET", `/api/Leave?${query}`);
        expect(res.status, query).toBe(400);
        expect(JSON.stringify(await problem(res)), query).not.toMatch(/SQLITE|no such column|syntax/i);
      }
      const sort = surface === "hono adapter" ? "-createdAt,title" : "createdAt:desc,title:asc";
      const ok = await call("GET", `/api/Leave?title=One&sort=${sort}&limit=5&offset=0`);
      expect(ok.status).toBe(200);
    });
  }
);

describe("the MCP tools of the node server", () => {
  const store = new MemoryStore(undefined, declaredStoreRules(kir));
  const server = new KerangkaServer(kir, { port: 4119, store, quiet: true });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch("http://localhost:4119/api/mcp/call", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Actor-Id": "u-1", "X-Actor-Roles": "staff", "X-Tenant-Id": String(args.tenantId ?? "A") },
      body: JSON.stringify({ name, arguments: args }),
    });
    return (await res.json()) as { isError?: boolean; content: Array<{ text: string }> };
  };

  beforeAll(async () => {
    await server.start();
    expect((await tool("create_leave", { id: "m-1", title: "One" })).isError).toBeFalsy();
  });
  afterAll(() => server.stop());

  it("hold a create and an update to the same boundary", async () => {
    for (const [name, args] of [
      ["create_leave", { id: "m-2", title: "Two", status: "approved" }],
      ["update_leave", { id: "m-1", patch: { status: "approved" } }],
      ["update_leave", { id: "m-1", patch: { evil: 1 } }],
      ["update_leave", { id: "m-1", patch: { tenantId: "B" } }],
    ] as const) {
      expect((await tool(name, args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(await store.get("Leave", "m-1", { tenantId: "A" })).toMatchObject({ status: "draft" });
    expect((await tool("update_leave", { id: "m-1", patch: { title: "One b" } })).isError).toBeFalsy();
  });

  it("run a transition only on a record of the caller's tenant", async () => {
    const other = await tool("transition_leave_submit", { id: "m-1", tenantId: "B" });
    expect(other.isError).toBe(true);
    expect(await store.get("Leave", "m-1", { tenantId: "A" })).toMatchObject({ status: "draft" });
    expect((await tool("transition_leave_submit", { id: "m-1" })).isError).toBeFalsy();
    expect(await store.get("Leave", "m-1", { tenantId: "A" })).toMatchObject({ status: "submitted" });
  });

  it("refuse a filter by an unknown name", async () => {
    expect((await tool("list_leave", { filter: { 'a"': 1 } })).isError).toBe(true);
    expect((await tool("list_leave", { filter: { title: "One b" } })).isError).toBeFalsy();
  });
});

describe("the properties a store keeps", () => {
  it("are the same to the engine, which ignores them, and to the DDL, which gives them columns", () => {
    expect([...STORE_OWNED_PROPERTIES].sort()).toEqual([...STORE_OWNED_FIELDS].sort());
  });
});
