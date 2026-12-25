/**
 * A condition for `read` in `permissions`, on both TypeScript servers and two stores: a caller lists
 * the records that they may read one by one, wherever records leave the server (ADR-0072).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "conditional-read",
  roles: ["clerk", "seller", "boss", "guest"],
  entities: {
    Deal: {
      fields: { id: "string!", ownerId: "string", region: "string", amount: "decimal(12,2)", archived: "boolean" },
      readFilter: "archived == false",
      permissions: {
        create: ["boss"],
        read: { boss: true, clerk: "ownerId == actor.id", seller: "amount < 100 && region == 'north'", guest: false },
        update: ["boss", "clerk"],
        delete: ["boss"],
      },
    },
    Secret: {
      fields: { id: "string!", ownerId: "string" },
      permissions: { create: ["boss"], read: { boss: true, clerk: "ownerId == actor.id && len(id) > 1" } },
    },
  },
  queries: {
    large: { from: "Deal", where: "amount > 10", orderBy: ["id"] },
    byRole: { from: "Deal", where: "contains(actor.roles, 'seller') || region == 'south'", orderBy: ["id"] },
  },
} as never);

type Answer = { status: number; body: any };
type Ask = (method: string, path: string, headers: Record<string, string>, body?: unknown) => Promise<Answer>;

const as = (id: string, ...roles: string[]) => ({ "X-Actor-Id": id, "X-Actor-Roles": roles.join(",") });
const boss = as("eve", "boss");

const read = async (response: Response): Promise<Answer> => {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
};

const sent = (method: string, headers: Record<string, string>, body: unknown) => ({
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
      ask = async (method, path, headers, body) =>
        read(await fetch(`http://localhost:${server!.port}${path}`, sent(method, headers, body)));
    } else {
      const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
      ask = async (method, path, headers, body) => read(await app.request(path, sent(method, headers, body)));
    }
    const deals = [
      { id: "a", ownerId: "ann", region: "north", amount: "9.50" },
      { id: "b", ownerId: "ann", region: "south", amount: "500.00" },
      { id: "c", ownerId: "bob", region: "north", amount: "50.00" },
      { id: "d", ownerId: "ann", region: "north", amount: "20.00", archived: true },
    ];
    for (const deal of deals) expect((await ask("POST", "/api/Deal", boss, deal)).status).toBe(201);
    expect((await ask("POST", "/api/Secret", boss, { id: "s1", ownerId: "ann" })).status).toBe(201);
  });
  afterAll(() => server?.stop());

  const ids = (body: any): string[] => (Array.isArray(body) ? body : body.items).map(({ id }: { id: string }) => id).sort();

  const callers: [string, Record<string, string>, string[]][] = [
    ["a role that may always read", boss, ["a", "b", "c"]],
    ["a role with a condition", as("ann", "clerk"), ["a", "b"]],
    ["another owner", as("bob", "clerk"), ["c"]],
    ["a condition on a decimal", as("sue", "seller"), ["a", "c"]],
    ["two roles with a condition", as("ann", "clerk", "seller"), ["a", "b", "c"]],
    ["a role with a condition and one that may always read", as("ann", "clerk", "boss"), ["a", "b", "c"]],
    ["a role with a condition and one that may never read", as("ann", "guest", "clerk"), ["a", "b"]],
  ];

  it.each(callers)("lists for %s what they may read one by one", async (_, caller, expected) => {
    const list = await ask("GET", "/api/Deal", caller);
    expect([list.status, ids(list.body)]).toEqual([200, expected]);
    const alone: string[] = [];
    for (const id of ["a", "b", "c", "d"]) {
      const { status } = await ask("GET", `/api/Deal/${id}`, caller);
      if (status === 200) alone.push(id);
      else expect(status).toBe(403);
    }
    expect(alone).toEqual(expected);
  });

  it("counts and pages only those", async () => {
    const page = await ask("GET", "/api/Deal/queries/large?limit=1", as("ann", "clerk"));
    expect(page.body).toMatchObject({ total: 1, items: [{ id: "b" }] });
  });

  it("lets a query ask for a role", async () => {
    expect(ids((await ask("GET", "/api/Deal/queries/byRole", as("ann", "clerk"))).body)).toEqual(["b"]);
    expect(ids((await ask("GET", "/api/Deal/queries/byRole", as("ann", "clerk", "seller"))).body)).toEqual(["a", "b", "c"]);
    expect(ids((await ask("GET", "/api/Deal/queries/byRole", boss)).body)).toEqual(["b"]);
  });

  it("adds a filter of the request to them", async () => {
    expect(ids((await ask("GET", "/api/Deal?ownerId=bob", as("ann", "clerk"))).body)).toEqual([]);
    expect(ids((await ask("GET", "/api/Deal?ownerId=ann", as("ann", "clerk", "seller"))).body)).toEqual(["a", "b"]);
  });

  it("gives a tool call the same records", async () => {
    const { tools } = (await ask("GET", "/api/mcp/tools", boss)).body;
    const name = tools.map((tool: { name: string }) => tool.name).find((tool: string) => /deal/i.test(tool) && /list/i.test(tool));
    const answer = await ask("POST", "/api/mcp/call", as("ann", "clerk"), { name, arguments: {} });
    const { text } = answer.body.content[0];
    expect(ids(JSON.parse(text.slice(text.search(/^[[{]/m))))).toEqual(["a", "b"]);
  });

  it("refuses who may not read at all", async () => {
    for (const caller of [as("gil", "guest"), {}]) {
      expect(await ask("GET", "/api/Deal", caller)).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED" } });
      expect(await ask("GET", "/api/Deal/a", caller)).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED" } });
    }
  });

  it("reads one record, and refuses the list, under a condition that a list cannot evaluate", async () => {
    expect((await ask("GET", "/api/Secret/s1", as("ann", "clerk"))).status).toBe(200);
    expect((await ask("GET", "/api/Secret/s1", as("bob", "clerk"))).status).toBe(403);
    expect(await ask("GET", "/api/Secret", as("ann", "clerk"))).toMatchObject({ status: 403, body: { code: "PERMISSION_NEEDS_RECORD" } });
    expect(ids((await ask("GET", "/api/Secret", boss)).body)).toEqual(["s1"]);
  });

  it.runIf(host === "node")("streams only the changes of records that the caller may read", async () => {
    const headers = { Accept: "text/event-stream", ...as("ann", "clerk") };
    const response = await fetch(`http://localhost:${server!.port}/api/Deal/events`, { headers });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (const id of ["c", "a"]) expect((await ask("PUT", `/api/Deal/${id}`, boss, { region: "north" })).status).toBe(200);
    let text = "";
    while (!/data:.*\n\n/.test(text)) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`the stream ended after: ${text}`);
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    expect(JSON.parse(/data:(.*)/.exec(text)![1]!)).toMatchObject({ id: "a" });
  });
});
