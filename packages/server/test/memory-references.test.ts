import { describe, expect, it, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const kir = compile(
  fs.readFileSync(path.resolve(__dirname, "../../../examples/invoicing.kerangka.json"), "utf-8")
);

const invoice = (customer: string) => ({
  number: "INV-1",
  customer,
  issuedOn: "2026-01-01",
  dueDate: "2026-02-01",
  status: "draft",
  lines: [{ description: "Consulting", qty: 1, unitPrice: 100 }],
});

async function serve(port: number, store?: MemoryStore) {
  const server = new KerangkaServer(kir, {
    devActor: { id: "dev-user", roles: kir.roles ?? [] },
    port,
    quiet: true,
    ...(store ? { store } : {}),
  });
  await server.start();
  const base = `http://localhost:${port}`;
  const send = (method: string, url: string, body?: unknown) =>
    fetch(`${base}${url}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { server, send };
}

describe("KerangkaServer on the default in-memory store enforces the model's references", () => {
  let server: KerangkaServer;
  let send: Awaited<ReturnType<typeof serve>>["send"];

  beforeAll(async () => {
    ({ server, send } = await serve(4021));
    const created = await send("POST", "/api/customer", { id: "cust-1", name: "Acme", email: "billing@acme.example" });
    expect(created.status).toBe(201);
  });

  afterAll(async () => {
    await server.stop();
  });

  it("answers a create that points at a customer that does not exist with 422 REFERENCE_NOT_FOUND", async () => {
    const res = await send("POST", "/api/invoice", invoice("nobody"));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("REFERENCE_NOT_FOUND");
    const list = await (await send("GET", "/api/invoice")).json();
    expect(list).toHaveLength(0);
  });

  it("accepts a create that points at an existing customer", async () => {
    const res = await send("POST", "/api/invoice", invoice("cust-1"));
    expect(res.status).toBe(201);
  });

  it("answers an update that points at a customer that does not exist with 422 and keeps the record", async () => {
    const res = await send("PUT", "/api/invoice/INV-1", { ...invoice("nobody") });
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("REFERENCE_NOT_FOUND");
    const kept = await (await send("GET", "/api/invoice/INV-1")).json();
    expect(kept.customer).toBe("cust-1");
  });

  it("answers a delete of a customer an invoice still uses with 409 REFERENCE_IN_USE", async () => {
    const res = await send("DELETE", "/api/customer/cust-1");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("REFERENCE_IN_USE");
  });

  it("deletes the customer once the invoice is gone", async () => {
    expect((await send("DELETE", "/api/invoice/INV-1")).status).toBe(204);
    expect((await send("DELETE", "/api/customer/cust-1")).status).toBe(204);
  });
});

describe("KerangkaServer on a store the host supplies", () => {
  it("leaves a plain MemoryStore as it is: it checks nothing", async () => {
    const { server, send } = await serve(4022, new MemoryStore());
    try {
      const res = await send("POST", "/api/invoice", invoice("nobody"));
      expect(res.status).toBe(201);
    } finally {
      await server.stop();
    }
  });
});
