/**
 * One model, both TypeScript servers, the same requests: what `KerangkaServer` answers is what the
 * Hono adapter answers (ADR-0057, ADR-0070).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, type KIRDocument } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "rest-parity",
  roles: ["clerk", "guest", "keeper"],
  types: { Price: { fields: { amount: "decimal(12,2)!", note: "string" } } },
  entities: {
    Item: {
      fields: {
        id: "string!",
        label: "string!",
        amount: "decimal(12,2)!",
        fee: "Price",
      },
      permissions: {
        create: ["clerk"],
        read: { clerk: true, keeper: "label == actor.id" },
        update: ["clerk"],
        delete: ["clerk"],
      },
      actions: {
        relabel: { input: { label: "string!" }, roles: ["clerk"], do: [{ set: { label: "input.label" } }] },
      },
    },
  },
  queries: {
    priced: { from: "Item", where: "amount > 1", orderBy: ["amount desc"], pageSize: 1 },
    brief: { from: "Item", select: ["id", "amount"], orderBy: ["id"] },
  },
} as never);

/** A model for PATCH: a value of a named type, a list, `json`, and what a caller may not set. */
const patchKir = compile({
  kerangka: "0.1",
  app: "rest-parity-patch",
  roles: ["clerk", "guest"],
  types: { Price: { fields: { amount: "decimal(12,2)!", note: "string" } } },
  entities: {
    Order: {
      fields: {
        id: "string!",
        title: "string!",
        memo: "string",
        total: "decimal(12,2)",
        fee: "Price",
        tags: "list<string>",
        meta: "json",
        doubled: { type: "decimal(12,2)", compute: "total * 2" },
      },
      permissions: { create: ["clerk"], read: ["clerk", "guest"], update: ["clerk"], delete: ["clerk"] },
    },
  },
} as never);

const tenantKir = compile({
  kerangka: "0.1",
  app: "rest-parity-tenants",
  multitenancy: { field: "tenantId" },
  entities: { Note: { fields: { id: "string!", body: "string!" } } },
  queries: { notes: { from: "Note", orderBy: ["id"] } },
} as never);

interface Asked {
  headers?: Record<string, string>;
  body?: unknown;
}

interface Host {
  name: string;
  ask(method: string, path: string, asked?: Asked): Promise<{ status: number; body: any; headers: Headers }>;
  stop(): Promise<void>;
}

const clerk = { "X-Actor-Id": "ann", "X-Actor-Roles": "clerk" };

const init = (method: string, { headers = clerk, body }: Asked) => ({
  method,
  headers: { "Content-Type": "application/json", ...headers },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
});

async function read(response: Response) {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // Not every answer is JSON.
  }
  return { status: response.status, body: body as any, headers: response.headers };
}

async function hosts(model: KIRDocument): Promise<Host[]> {
  const server = new KerangkaServer(model, { port: 0, quiet: true });
  await server.start();
  const app = createKerangkaHonoApp(model, { trustContextHeaders: true });
  return [
    {
      name: "node",
      ask: async (method, path, asked = {}) =>
        read(await fetch(`http://localhost:${server.port}${path}`, init(method, asked))),
      stop: () => server.stop(),
    },
    {
      name: "hono",
      ask: async (method, path, asked = {}) => read(await app.request(path, init(method, asked))),
      stop: async () => undefined,
    },
  ];
}

let patches: Host[];
let plain: Host[];
let tenants: Host[];

/** Each server has its own store, so the moment a record was written differs. */
const timeless = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null, (key, held) => (key === "createdAt" || key === "updatedAt" ? "-" : held)));

/** The answer of the Node server, which the Hono adapter must give too. */
async function both(on: Host[], method: string, path: string, asked: Asked = {}) {
  const [node, hono] = await Promise.all(on.map((host) => host.ask(method, path, asked)));
  expect({ status: hono!.status, code: hono!.body?.code }).toEqual({ status: node!.status, code: node!.body?.code });
  if (node!.status < 400) expect(timeless(hono!.body)).toEqual(timeless(node!.body));
  return node!;
}

beforeAll(async () => {
  plain = await hosts(kir);
  tenants = await hosts(tenantKir);
  patches = await hosts(patchKir);
  for (const [id, amount] of [["a", 12.5], ["b", "3"], ["queries", 0.5]] as const) {
    for (const host of plain) {
      expect((await host.ask("POST", "/api/Item", { body: { id, label: id, amount } })).status).toBe(201);
    }
  }
});
afterAll(async () => {
  await Promise.all([...plain, ...tenants, ...patches].map((host) => host.stop()));
});

describe("the values of a record", () => {
  const fields = { label: "c", amount: 7, fee: { amount: "2.5" } };
  const wire = { label: "c", amount: "7.00", fee: { amount: "2.50" } };

  it("are the same in a create, a read, a list, an update and an action", async () => {
    const made = await both(patches, "POST", "/api/Order", { body: { id: "v-1", title: "t", total: 7, fee: { amount: "2.5" } } });
    expect(made.body).toMatchObject({ total: "7.00", doubled: "14.00", fee: { amount: "2.50" } });
    expect((await both(patches, "GET", "/api/Order/v-1")).body).toEqual(made.body);
    expect((await both(patches, "PUT", "/api/Order/v-1", { body: { total: 8 } })).body.total).toBe("8.00");

    const [node, hono] = await Promise.all(patches.map((host) => host.ask("GET", "/api/Order?where=%5B%22%3D%3D%22%2C%5B%22get%22%2C%22id%22%5D%2C%22v-1%22%5D")));
    expect(timeless(hono!.body.items)).toEqual(timeless(node!.body));
    expect(node!.body[0].total).toBe("8.00");
  });

  it("are the same after an action", async () => {
    for (const host of plain) await host.ask("POST", "/api/Item", { body: { ...fields, id: "v-2" } });
    const [node, hono] = await Promise.all(
      plain.map((host) => host.ask("POST", "/api/Item/v-2/actions/relabel", { body: { label: "c" } }))
    );
    expect(timeless(hono!.body.record)).toEqual(timeless(node!.body.record));
    expect(node!.body.record).toMatchObject(wire);
    for (const host of plain) expect((await host.ask("DELETE", "/api/Item/v-2")).status).toBe(204);
  });

  it("are the same in the result of every tool", async () => {
    /** Calls a tool as a clerk and returns the record, or the records, that its text shows. */
    const call = async (host: Host, name: string, args: Record<string, unknown>) => {
      // The Node server is told who calls in the arguments, the Hono adapter by the request (ADR-0047).
      const given = host.name === "node" ? { ...args, roles: ["clerk"], actorId: "ann" } : args;
      const answer = await host.ask("POST", "/api/mcp/call", { body: { name, arguments: given } });
      const { text } = answer.body.content[0] as { text: string };
      expect([name, answer.body.isError ?? false, text]).toEqual([name, false, text]);
      return timeless(JSON.parse(text.slice(text.search(/^[[{]/m)))) as any;
    };
    const names = plain[0]!.ask("GET", "/api/mcp/tools").then((r) => r.body.tools.map((t: { name: string }) => t.name));
    const tool = async (suffix: RegExp) => ((await names) as string[]).find((name) => /item/i.test(name) && suffix.test(name))!;
    const steps: [RegExp, Record<string, unknown>][] = [
      [/create/i, { ...fields, id: "v-3" }],
      [/get/i, { id: "v-3" }],
      [/list/i, { filter: { id: "v-3" } }],
      [/update/i, { id: "v-3", patch: { amount: 7 } }],
      [/relabel/i, { id: "v-3", label: "c" }],
    ];
    for (const [suffix, args] of steps) {
      const name = await tool(suffix);
      const [node, hono] = await Promise.all(plain.map((host) => call(host, name, args)));
      expect([name, hono]).toEqual([name, node]);
      expect([name, [node].flat()[0]]).toMatchObject([name, wire]);
    }
    for (const host of plain) expect((await host.ask("DELETE", "/api/Item/v-3")).status).toBe(204);
  });
});

describe("named queries", () => {
  it("answers a page with exact decimals and a cursor to the next", async () => {
    const first = await both(plain, "GET", "/api/Item/queries/priced");
    expect(first.body).toMatchObject({ query: "priced", total: 2, limit: 1, offset: 0 });
    expect(first.body.items).toMatchObject([{ id: "a", amount: "12.50" }]);
    const next = await both(plain, "GET", `/api/Item/queries/priced?cursor=${first.body.nextCursor}`);
    expect(next.body.items).toMatchObject([{ id: "b", amount: "3.00" }]);
    expect(next.body.nextCursor).toBeUndefined();
  });

  it("answers the fields that the query selects", async () => {
    const page = await both(plain, "GET", "/api/item/queries/brief?limit=2&offset=1");
    expect(page.body.items).toEqual([{ id: "b", amount: "3.00" }, { id: "queries", amount: "0.50" }]);
  });

  it("refuses what it cannot answer", async () => {
    const cases: [string, Asked, number, string][] = [
      ["/api/Item/queries/nope", {}, 404, "NOT_FOUND"],
      ["/api/Item/queries/constructor", {}, 404, "NOT_FOUND"],
      ["/api/Nothing/queries/priced", {}, 404, "UNKNOWN_ENTITY"],
      ["/api/Item/queries/priced", { headers: {} }, 403, "PERMISSION_DENIED"],
      ["/api/Item/queries/priced", { headers: { "X-Actor-Roles": "guest" } }, 403, "PERMISSION_DENIED"],
      ["/api/Item/queries/priced", { headers: { "X-Actor-Roles": "keeper" } }, 403, "PERMISSION_NEEDS_RECORD"],
      ["/api/Item/queries/priced?sort=nothing", {}, 400, "UNKNOWN_FIELD"],
      ["/api/Item/queries/priced?sort=amount:up", {}, 400, "INPUT_INVALID"],
      ["/api/Item/queries/priced?limit=all", {}, 400, "INPUT_INVALID"],
      [`/api/Item/queries/priced?cursor=${Buffer.from('{"offset":-1}').toString("base64url")}`, {}, 400, "INPUT_INVALID"],
    ];
    for (const [path, asked, status, code] of cases) {
      const answer = await both(plain, "GET", path, asked);
      expect([path, answer.status, answer.body.code]).toEqual([path, status, code]);
    }
  });

  it("keeps the records of tenants apart", async () => {
    const alpha = { "X-Tenant-Id": "alpha" };
    for (const host of tenants) {
      expect((await host.ask("POST", "/api/Note", { headers: alpha, body: { id: "n", body: "x" } })).status).toBe(201);
    }
    expect((await both(tenants, "GET", "/api/Note/queries/notes", { headers: alpha })).body.total).toBe(1);
    expect((await both(tenants, "GET", "/api/Note/queries/notes", { headers: { "X-Tenant-Id": "beta" } })).body.total).toBe(0);
    // Each host words the refusal its own way, as for a list.
    for (const host of tenants) expect((await host.ask("GET", "/api/Note/queries/notes", { headers: {} })).status).toBe(403);
  });

  it("still reads a record whose id is `queries`", async () => {
    for (const host of plain) {
      expect((await host.ask("GET", "/api/Item/queries")).body).toMatchObject({ id: "queries" });
    }
  });
});

describe("PATCH", () => {
  let next = 0;
  const order = async () => {
    const id = `o-${next++}`;
    const body = { id, title: "One", memo: "keep", total: "10", fee: { amount: "1", note: "x" }, tags: ["a", "b"], meta: { a: { b: 1, c: 2 } } };
    for (const host of patches) expect((await host.ask("POST", "/api/Order", { body })).status).toBe(201);
    return `/api/Order/${id}`;
  };

  it("keeps what is left out, removes what is null, merges an object and replaces a list", async () => {
    const path = await order();
    const body = { title: "Two", memo: null, total: 11.5, fee: { note: null }, tags: ["c"], meta: { a: { b: null, d: 3 }, e: null } };
    const patched = await both(patches, "PATCH", path, { body });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ title: "Two", memo: null, total: "11.50", doubled: "23.00", tags: ["c"] });
    expect(patched.body.fee).toEqual({ amount: "1.00" });
    expect(patched.body.meta).toEqual({ a: { c: 2, d: 3 } });
    expect((await both(patches, "GET", path)).body).toEqual(patched.body);
  });

  it("takes a merge patch media type, and keeps a member called __proto__", async () => {
    const path = await order();
    const headers = { ...clerk, "Content-Type": "application/merge-patch+json" };
    const patched = await both(patches, "PATCH", path, { headers, body: '{"meta":{"__proto__":{"x":1}}}' });
    expect(Object.keys(patched.body.meta).sort()).toEqual(["__proto__", "a"]);
  });

  it("refuses what a PUT refuses, and stores nothing of it", async () => {
    const path = await order();
    const before = (await both(patches, "GET", path)).body;
    const cases: [Asked, number, string][] = [
      [{ body: { title: null } }, 422, "INPUT_INVALID"],
      [{ body: { fee: { amount: null } } }, 422, "INPUT_INVALID"],
      [{ body: { nothing: 1 } }, 422, "INPUT_INVALID"],
      [{ body: { nothing: null } }, 422, "INPUT_INVALID"],
      [{ body: { id: "other" } }, 422, "INPUT_INVALID"],
      [{ body: [{ op: "remove", path: "/memo" }] }, 400, "INVALID_BODY"],
      [{ body: "{" }, 400, "INVALID_JSON"],
      [{ headers: { "X-Actor-Roles": "guest" }, body: { title: "No" } }, 403, "PERMISSION_DENIED"],
      [{ headers: { ...clerk, "If-Match": "7" }, body: { title: "No" } }, 409, "VERSION_CONFLICT"],
    ];
    for (const [asked, status, code] of cases) {
      const answer = await both(patches, "PATCH", path, asked);
      expect([asked.body, answer.status, answer.body.code]).toEqual([asked.body, status, code]);
    }
    expect((await both(patches, "GET", path)).body).toEqual(before);
    expect((await both(patches, "PATCH", "/api/Order/none", { body: { title: "No" } })).status).toBe(404);
  });

  it("answers a repeated key with the first answer, and another body with a conflict", async () => {
    const path = await order();
    const headers = { ...clerk, "Idempotency-Key": "key-1", "If-Match": "1" };
    const first = await both(patches, "PATCH", path, { headers, body: { title: "Once" } });
    const again = await both(patches, "PATCH", path, { headers, body: { title: "Once" } });
    expect(again.body).toEqual(first.body);
    expect(again.headers.get("X-Idempotent-Replayed")).toBe("true");
    expect((await both(patches, "PATCH", path, { headers, body: { title: "Twice" } })).body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("is allowed from a browser", async () => {
    for (const host of patches) {
      const answer = await host.ask("OPTIONS", "/api/Order/o-0", { headers: {} });
      expect(answer.headers.get("Access-Control-Allow-Methods")).toContain("PATCH");
    }
  });
});

describe("a method that a route does not have", () => {
  it("is answered 405 with the methods it has", async () => {
    const cases: [string, string, string][] = [
      ["PATCH", "/api/Item", "GET, POST"],
      ["POST", "/api/Item/a", "GET, PUT, PATCH, DELETE"],
      ["POST", "/api/Item/queries/priced", "GET"],
      ["GET", "/api/Item/a/actions/relabel", "POST"],
    ];
    for (const [method, path, allow] of cases) {
      const [node, hono] = await Promise.all(plain.map((host) => host.ask(method, path)));
      expect([path, node!.status, node!.headers.get("Allow")]).toEqual([path, 405, allow]);
      expect([path, hono!.status, hono!.headers.get("Allow")]).toEqual([path, 405, allow]);
      expect((await both(plain, method, path)).body.code).toBe("METHOD_NOT_ALLOWED");
    }
  });

  it("leaves a path that no route answers as it was, and a route that a host adds", async () => {
    for (const host of plain) expect((await host.ask("GET", "/api/Item/a/b/c/d")).status).toBe(404);
    const app = createKerangkaHonoApp(kir);
    app.post("/api/Item/export", (c) => c.text("mine"));
    expect(await (await app.request("/api/Item/export", { method: "POST" })).text()).toBe("mine");
  });
});
