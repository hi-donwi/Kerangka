/**
 * A decimal through both servers (spec/semantics/numbers.md, ADR-0057): exact where the store can
 * hold it, and refused by name where it cannot, never rounded without a word.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "ledger",
  entities: {
    Entry: {
      fields: {
        label: "string!",
        amount: "decimal(28,2)!",
        rate: "decimal(9,4) = 0",
        fee: { type: "decimal(28,2)", compute: "amount * rate" },
      },
    },
  },
} as never);

const sqlite = (): StorePort => {
  const store = new SqliteStore({ kir });
  store.initSchema();
  return store;
};
const memory = (): StorePort => new MemoryStore(undefined, declaredStoreRules(kir));

const cases = (["node", "hono"] as const).flatMap((surface) => [
  { surface, name: "memory", store: memory, exact: true },
  { surface, name: "sqlite", store: sqlite, exact: false },
]);

let nextPort = 4210;

describe.each(cases)("$name through $surface", ({ surface, store, exact }) => {
  let send: (method: string, route: string, body?: unknown) => Promise<Response>;
  let stop: () => Promise<void> = async () => undefined;

  beforeAll(async () => {
    const init = (method: string, body?: unknown) => ({
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (surface === "node") {
      const port = nextPort++;
      const server = new KerangkaServer(kir, { port, store: store(), quiet: true });
      await server.start();
      stop = () => server.stop();
      send = (method, route, body) => fetch(`http://localhost:${port}${route}`, init(method, body));
    } else {
      const app = createKerangkaHonoApp(kir, { store: store() });
      send = async (method, route, body) => app.request(route, init(method, body));
    }
  });
  afterAll(() => stop());

  it("stores and returns an amount of fifteen digits as it was sent", async () => {
    expect((await send("POST", "/api/Entry", { id: "e-1", label: "a", amount: "1234567890123.45", rate: "0.5" })).status).toBe(201);
    const read = (await (await send("GET", "/api/Entry/e-1")).json()) as Record<string, unknown>;
    expect(Number(read.amount).toFixed(2)).toBe("1234567890123.45");
  });

  it("keeps a longer one to the last digit, or says that it cannot", async () => {
    const answer = await send("POST", "/api/Entry", { id: "e-2", label: "b", amount: "9007199254740993.01" });
    if (exact) {
      expect(answer.status).toBe(201);
      expect(await (await send("GET", "/api/Entry/e-2")).json()).toMatchObject({ amount: "9007199254740993.01" });
      const sorted = (await (await send("GET", `/api/Entry?sort=${surface === "node" ? "amount:desc" : "-amount"}`)).json()) as
        | Record<string, unknown>[]
        | { items: Record<string, unknown>[] };
      expect((Array.isArray(sorted) ? sorted : sorted.items).map((row) => row.id)).toEqual(["e-2", "e-1"]);
    } else {
      expect(answer.status).toBe(422);
      expect(await answer.json()).toMatchObject({ code: "DECIMAL_PRECISION", errors: [{ field: "amount" }] });
      expect((await send("GET", "/api/Entry/e-2")).status).toBe(404);
    }
  });

  it("refuses more digits than a decimal has", async () => {
    const answer = await send("POST", "/api/Entry", { id: "e-3", label: "c", amount: "123456789012345678901234567890.01" });
    expect(answer.status).toBe(422);
    expect(await answer.json()).toMatchObject({ errors: [{ field: "amount", code: "INVALID_DECIMAL" }] });
  });
});

describe("the Node server's wire form", () => {
  it("rounds a computed amount half to even", async () => {
    const server = new KerangkaServer(kir, { port: nextPort, store: memory(), quiet: true });
    await server.start();
    try {
      const answer = await fetch(`http://localhost:${nextPort}/api/Entry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "f-1", label: "fee", amount: "1.50", rate: "0.35" }),
      });
      expect(await answer.json()).toMatchObject({ amount: "1.50", fee: "0.52" });
    } finally {
      await server.stop();
    }
  });
});
