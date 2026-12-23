import { afterEach, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { MemoryStore } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "payments",
  decisions: {
    route: {
      hitPolicy: "unique",
      inputs: [{ name: "amount", type: "decimal" }],
      outputs: [{ name: "status", type: "string" }],
      rows: [
        { amount: ">= 0", status: "small" },
        { amount: ">= 10", status: "large" },
      ],
    },
  },
  entities: {
    Payment: { fields: { id: "string!", amount: "decimal(12,2)", status: { type: "string", compute: "route(amount)" } } },
  },
} as never);

const create = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "p-1", amount: "50.00" }),
};

describe("a create whose decision table does not decide", () => {
  let server: KerangkaServer | undefined;
  afterEach(() => server?.stop());

  it("is refused by the Hono adapter with the reason", async () => {
    const store = new MemoryStore();
    const res = await createKerangkaHonoApp(kir, { store }).request("/api/payment", create);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "UNIQUE_VIOLATION" });
    expect(await store.get("Payment", "p-1")).toBeFalsy();
  });

  it("is refused by the Node server with the reason", async () => {
    const store = new MemoryStore();
    server = new KerangkaServer(kir, { port: 34977, quiet: true, store });
    await server.start();
    const res = await fetch("http://localhost:34977/api/payment", create);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "UNIQUE_VIOLATION" });
    expect(await store.get("Payment", "p-1")).toBeFalsy();
  });
});
