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
  for (const [id, amount] of [["a", 12.5], ["b", "3"], ["queries", 0.5]] as const) {
    for (const host of plain) {
      expect((await host.ask("POST", "/api/Item", { body: { id, label: id, amount } })).status).toBe(201);
    }
  }
});
afterAll(async () => {
  await Promise.all([...plain, ...tenants].map((host) => host.stop()));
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
