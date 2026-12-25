/**
 * A request is answered as it was sent, on both TypeScript servers: a filter is read as the type of
 * its field, a `where` or a cursor that cannot be read is refused, a named query keeps its
 * `maxLimit`, and no argument of a tool call says who is calling.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, generateOpenAPI } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "requests-as-sent",
  roles: ["clerk", "boss"],
  types: { Money: "decimal(20,2)", Fee: { fields: { amount: "decimal(12,2)!", count: "int", note: "string" } } },
  entities: {
    Line: { embedded: true, fields: { sku: "string" } },
    Bin: { fields: { id: "int!" }, permissions: { create: ["clerk"], read: ["clerk"] } },
    Item: {
      fields: {
        id: "string!",
        qty: "int",
        ratio: "float",
        price: "decimal",
        total: "Money",
        urgent: "bool",
        bin: "ref(Bin)",
        roles: "string",
        fee: "Fee",
        line: "Line",
        tags: "list<int>",
        meta: "json",
      },
      permissions: { create: ["clerk"], read: ["clerk"], update: ["clerk"], delete: ["boss"] },
      actions: { mark: { input: { actorId: "string!" }, roles: ["boss"], do: [{ set: { roles: "input.actorId" } }] } },
    },
  },
  queries: {
    all: { from: "Item", orderBy: ["id"], pageSize: 1, maxLimit: 2 },
    wide: { from: "Item", pageSize: 500 },
    plain: { from: "Item" },
    narrow: { from: "Item", pageSize: 500, maxLimit: 3 },
  },
} as never);

type Answer = { status: number; body: any };
type Ask = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer>;

const clerk = { "X-Actor-Id": "ann", "X-Actor-Roles": "clerk" };

const read = async (response: Response): Promise<Answer> => {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
};

const sent = (method: string, body: unknown, headers: Record<string, string>) => ({
  method,
  headers: { "Content-Type": "application/json", ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const stores: Record<string, () => StorePort> = {
  memory: () => new MemoryStore(),
  SQLite: () => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    return store;
  },
};

const cases = ["node", "hono"].flatMap((host) => Object.keys(stores).map((store) => [host, store] as const));

describe.each(cases)("the %s host over %s", (host, kind) => {
  let ask: Ask;
  let server: KerangkaServer | undefined;

  beforeAll(async () => {
    const store = stores[kind]!();
    if (host === "node") {
      server = new KerangkaServer(kir, { port: 0, store, quiet: true });
      await server.start();
      ask = async (method, path, body, headers = clerk) =>
        read(await fetch(`http://localhost:${server!.port}${path}`, sent(method, body, headers)));
    } else {
      const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
      ask = async (method, path, body, headers = clerk) => read(await app.request(path, sent(method, body, headers)));
    }
    expect((await ask("POST", "/api/Bin", { id: 7 })).status).toBe(201);
    const items = [
      {
        id: "a", qty: 3, ratio: 1.5, price: "12.50", total: "123456789012.34", urgent: true, bin: 7,
        fee: { amount: "2.50", count: 2 }, line: { sku: "x" }, tags: [1, 2], meta: { any: { depth: 1 } },
      },
      { id: "b", qty: 4, ratio: 2, price: "3", total: "3", urgent: false },
      { id: "c", qty: 5 },
    ];
    for (const item of items) expect((await ask("POST", "/api/Item", item)).status).toBe(201);
  });
  afterAll(() => server?.stop());

  const listed = async (path: string) => {
    const { status, body } = await ask("GET", path);
    expect([path, status]).toEqual([path, 200]);
    return (Array.isArray(body) ? body : body.items).map((item: { id: string }) => item.id);
  };

  it.each([
    ["qty=3", ["a"]],
    ["ratio=1.5", ["a"]],
    ["ratio=2.0", ["b"]],
    ["price=12.50", ["a"]],
    ["price=12.5", ["a"]],
    ["total=123456789012.34", ["a"]],
    ["urgent=true", ["a"]],
    ["urgent=false", ["b"]],
    ["bin=7", ["a"]],
    ["version=1", ["a", "b", "c"]],
  ])("filters a list by %s", async (query, ids) => {
    expect((await listed(`/api/Item?${query}`)).sort()).toEqual(ids);
  });

  it.each(["qty=three", "qty=3.5", "qty=", "ratio=x", "price=1,5", "urgent=yes", "urgent=1", "bin=x"])(
    "refuses the filter %s",
    async (query) => {
      const { status, body } = await ask("GET", `/api/Item?${query}`);
      expect([status, body.code]).toEqual([400, "INPUT_INVALID"]);
      expect(body.detail).toContain(`'${query.split("=")[0]}'`);
    }
  );

  it("reads the filter of the list tool in the same way", async () => {
    const call = async (filter: unknown) => (await ask("POST", "/api/mcp/call", { name: "list_item", arguments: { filter } })).body;
    expect((await call({ qty: "3" })).content[0].text).toContain('"a"');
    expect((await call({ qty: 3 })).content[0].text).toContain('"a"');
    expect(await call({ urgent: "maybe" })).toMatchObject({ isError: true });
  });

  it.each([
    ["not JSON", "{oops", "not valid JSON"],
    ["no array", '{"qty":3}', "array"],
    ["a text", '"qty"', "array"],
    ["an operator there is none of", '["like",["get","id"],"a"]', "'like'"],
    ["one inside another", '["and",["~",["get","id"],"a"]]', "'~'"],
    ["an object for a value", '["<",["get","id"],{"toString":1}]', "object"],
  ])("refuses a where that is %s", async (_what, where, says) => {
    const { status, body } = await ask("GET", `/api/Item?where=${encodeURIComponent(where)}`);
    expect([status, body.code]).toEqual([400, "QUERY_INVALID"]);
    expect(body.detail).toContain(says);
  });

  const query = (where: unknown) => `/api/Item?where=${encodeURIComponent(JSON.stringify(where))}`;

  it.each([
    [["==", ["get", "qty"], "3"], ["a"]],
    [["==", ["get", "qty"], ["literal", 3]], ["a"]],
    [["==", "3", ["get", "qty"]], ["a"]],
    [[">", ["get", "qty"], "4"], ["c"]],
    [["==", ["get", "price"], "12.50"], ["a"]],
    [["==", ["get", "total"], "123456789012.34"], ["a"]],
    [["==", ["get", "urgent"], "true"], ["a"]],
    [["==", ["get", "bin"], "7"], ["a"]],
    [["in", ["get", "qty"], ["literal", ["3", 4]]], ["a", "b"]],
    [["in", "2", ["get", "tags"]], ["a"]],
    [["and", ["==", ["get", "version"], "1"], ["not", ["is_null", ["get", "price"]]]], ["a", "b"]],
    [["==", ["get", "fee", "amount"], "2.50"], ["a"]],
    [["==", ["get", "fee", "count"], "2"], ["a"]],
    [["==", ["get", "line", "sku"], "x"], ["a"]],
    [["==", ["get", "meta", "any", "depth"], 1], ["a"]],
    [["is_null", ["get", "qty"]], []],
    [["==", ["get", "price"], null], ["c"]],
    [["!=", ["get", "createdAt"], "never"], ["a", "b", "c"]],
  ])("reads the where %j", async (where, ids) => {
    expect((await listed(query(where))).sort()).toEqual(ids);
  });

  it.each([
    [["==", ["get", "nope"], 1], "nope"],
    [["!=", ["get", "nope"], 1], "nope"],
    [["or", ["is_null", ["get", "qty"]], ["get", "nope"]], "nope"],
    [["==", 1, ["get", "fee", "nope"]], "fee.nope"],
    [["==", ["get", "line", "nope"], 1], "line.nope"],
    [["==", ["get", "bin", "id"], 7], "bin.id"],
    [["==", ["get", "qty", "x"], 1], "qty.x"],
    [["==", ["get", "fee.amount"], 1], "fee.amount"],
  ])("refuses the where %j, which names no field", async (where, name) => {
    const { status, body } = await ask("GET", query(where));
    expect([status, body.code]).toEqual([400, "UNKNOWN_FIELD"]);
    expect(body.detail).toContain(`'${name}'`);
  });

  it.each([
    [["==", ["get", "qty"], "three"], "qty"],
    [["<", "x", ["get", "ratio"]], "ratio"],
    [["==", ["get", "urgent"], 1], "urgent"],
    [["in", ["get", "qty"], ["literal", [3, "x"]]], "qty"],
    [["in", "x", ["get", "tags"]], "tags"],
    [["==", ["get", "fee", "amount"], "1,5"], "fee.amount"],
  ])("refuses the where %j, whose value is of another type", async (where, name) => {
    const { status, body } = await ask("GET", query(where));
    expect([status, body.code]).toEqual([400, "INPUT_INVALID"]);
    expect(body.detail).toContain(`'${name}'`);
  });

  it.each([
    ["sort=qty:up", "INPUT_INVALID"],
    ["sort=qty:", "INPUT_INVALID"],
    ["sort=nope:asc", "UNKNOWN_FIELD"],
    ["sort=-", "UNKNOWN_FIELD"],
  ])("refuses %s", async (sort, code) => {
    const { status, body } = await ask("GET", `/api/Item?${sort}`);
    expect([status, body.code]).toEqual([400, code]);
  });

  it("sorts as either form of a sort says", async () => {
    expect(await listed("/api/Item?sort=qty:desc")).toEqual(["c", "b", "a"]);
    expect(await listed("/api/Item?sort=-qty")).toEqual(["c", "b", "a"]);
  });

  it.each([
    ["wide", "", 500],
    ["wide", "?limit=500", 500],
    ["wide", "?limit=501", 500],
    ["plain", "", 20],
    ["plain", "?limit=500", 100],
    ["narrow", "", 3],
  ])("answers the query %s%s with a page of %i", async (name, search, limit) => {
    const { status, body } = await ask("GET", `/api/Item/queries/${name}${search}`);
    expect([status, body.limit]).toEqual([200, limit]);
  });

  it("holds a named query to its maxLimit", async () => {
    const { body } = await ask("GET", "/api/Item/queries/all?limit=1000");
    expect([body.limit, body.items.length]).toEqual([2, 2]);
    expect((await ask("GET", `/api/Item/queries/all?limit=1000&cursor=${body.nextCursor}`)).body.items).toHaveLength(1);
  });

  it.each(["rubbish", "eyJhIjoxfQ", "bnVsbA"])("refuses the cursor %s of a named query", async (cursor) => {
    const { status, body } = await ask("GET", `/api/Item/queries/all?cursor=${cursor}`);
    expect([status, body.code]).toEqual([400, "INPUT_INVALID"]);
    expect(body.detail).toContain("cursor");
  });

  it("refuses a cursor of a list that it cannot read", async () => {
    expect((await ask("GET", "/api/Item?cursor=rubbish")).status).toBe(400);
  });

  describe("a tool call", () => {
    const tool = async (name: string, args: Record<string, unknown>, headers: Record<string, string> = clerk) =>
      (await ask("POST", "/api/mcp/call", { name, arguments: args }, headers)).body as { isError?: boolean; content: { text: string }[] };

    it("takes no role from its arguments", async () => {
      const claimed = { roles: ["boss"], actorId: "root" };
      expect(await tool("delete_item", { id: "c", ...claimed })).toMatchObject({ isError: true });
      expect(await tool("delete_item", { id: "c", ...claimed }, {})).toMatchObject({ isError: true });
      expect(await tool("list_item", claimed, {})).toMatchObject({ isError: true });
      expect((await ask("GET", "/api/Item/c")).status).toBe(200);
    });

    it("acts for the caller of the request, whatever its arguments say", async () => {
      expect((await tool("list_item", { roles: [], actorId: "nobody" })).isError).toBeFalsy();
      const boss = { "X-Actor-Id": "bo", "X-Actor-Roles": "boss,clerk" };
      // A field and an input of these names are the model's own, and still arrive.
      const marked = await tool("action_item_mark", { id: "b", actorId: "given" }, boss);
      expect(marked.content[0]!.text).not.toMatch(/^(Error|Action execution failed|[A-Z_]+:)/);
      expect((await ask("GET", "/api/Item/b")).body.roles).toBe("given");
      expect((await tool("create_item", { id: "d", roles: "kept" })).isError).toBeFalsy();
      expect((await ask("GET", "/api/Item/d")).body.roles).toBe("kept");
    });
  });
});

describe("the dev actor", () => {
  const server = new KerangkaServer(kir, { port: 0, quiet: true, devActor: { id: "dev", roles: ["clerk"] } });
  beforeAll(() => server.start());
  afterAll(() => server.stop());

  it("is the caller of a tool call that names nobody in its headers", async () => {
    const response = await fetch(`http://localhost:${server.port}/api/mcp/call`, {
      method: "POST",
      body: JSON.stringify({ name: "create_item", arguments: { id: "e", roles: "kept" } }),
    });
    expect((await response.json()).isError).toBeFalsy();
  });
});

const tenantKir = compile({
  kerangka: "0.1",
  app: "requests-as-sent-tenants",
  multitenancy: { field: "tenantId" },
  entities: { Note: { fields: { id: "string!" } } },
} as never);

describe("the tenant of a tool call", () => {
  const store = new MemoryStore();
  const server = new KerangkaServer(tenantKir, { port: 0, store, quiet: true });
  beforeAll(async () => {
    await server.start();
    await store.create("Note", { id: "theirs", tenantId: "globex" }, { tenantId: "globex" });
  });
  afterAll(() => server.stop());

  const tool = async (name: string, args: object, headers: Record<string, string>) =>
    (await (await fetch(`http://localhost:${server.port}/api/mcp/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name, arguments: args }),
    })).json()) as { isError?: boolean; content: { text: string }[] };

  it("is that of the request", async () => {
    const acme = { "X-Tenant-Id": "acme" };
    expect((await tool("list_note", { tenantId: "globex" }, acme)).content[0]!.text).not.toContain("theirs");
    expect((await tool("delete_note", { id: "theirs", tenantId: "globex" }, acme)).isError).toBe(true);
    expect((await tool("create_note", { id: "x", tenantId: "globex" }, {})).isError).toBe(true);
    expect((await tool("create_note", { id: "mine", tenantId: "globex" }, acme)).isError).toBeFalsy();
    expect(await store.get("Note", "mine", { tenantId: "acme" })).toMatchObject({ tenantId: "acme" });
  });
});

it("says in the document the pages a named query answers", () => {
  const paths = (generateOpenAPI(kir) as any).paths;
  const limitOf = (name: string) =>
    paths[`/api/item/queries/${name}`].get.parameters.find((parameter: { name?: string }) => parameter.name === "limit");
  expect([limitOf("wide").schema.default, limitOf("plain").schema.default, limitOf("narrow").schema.default]).toEqual([500, 20, 3]);
  expect(limitOf("wide").description).toContain("500");
  expect(limitOf("plain").description).toContain("100");
  expect(JSON.stringify(paths["/api/item"].get)).toContain("QUERY_INVALID");
});

/** Who a model keeps out, or lets everyone in (ADR-0069), holds for tool calls and queries too. */
const closed = compile({
  kerangka: "0.1",
  app: "closed",
  access: "closed",
  roles: ["clerk"],
  entities: {
    Note: {
      fields: { id: "string!" },
      permissions: { create: "everyone", read: "everyone" },
      actions: { ping: { roles: "everyone", do: [] }, purge: { do: [] } },
    },
    Vault: { fields: { id: "string!" } },
  },
  queries: { notes: { from: "Note" }, vaults: { from: "Vault" } },
} as never);

describe.each(["node", "hono"])("a closed model on the %s host", (host) => {
  let send: (path: string, init?: RequestInit) => Promise<Response>;
  let server: KerangkaServer | undefined;

  beforeAll(async () => {
    const store = new MemoryStore();
    await store.create("Note", { id: "n" });
    if (host === "node") {
      server = new KerangkaServer(closed, { port: 0, store, quiet: true });
      await server.start();
      send = (path, init) => fetch(`http://localhost:${server!.port}${path}`, init);
    } else {
      const app = createKerangkaHonoApp(closed, { store, trustContextHeaders: true });
      send = async (path, init) => app.request(path, init);
    }
  });
  afterAll(async () => server?.stop());

  const call = async (name: string) =>
    read(await send("/api/mcp/call", sent("POST", { name, arguments: { id: "n", roles: ["clerk"] } }, {})));

  it("lets anyone do what is for everyone, and nobody what is not said", async () => {
    expect((await call("action_note_ping")).body.isError).toBeUndefined();
    expect((await call("action_note_purge")).body.isError).toBe(true);
    expect((await read(await send("/api/Note/queries/notes"))).status).toBe(200);
    expect((await read(await send("/api/Vault/queries/vaults", { headers: clerk }))).status).toBe(403);
    expect((await read(await send(`/api/Vault?where=${encodeURIComponent('["==",["get","nope"],1]')}`))).status).toBe(403);
  });
});
