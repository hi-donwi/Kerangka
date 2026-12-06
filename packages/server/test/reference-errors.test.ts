import { describe, expect, it, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@kerangka/compiler";
import { MemoryStore, ReferenceConstraintError } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const kir = compile(
  fs.readFileSync(path.resolve(__dirname, "../../../examples/invoicing.kerangka.json"), "utf-8")
);

/**
 * A store that enforces references with foreign keys refuses with a `ReferenceConstraintError`.
 * The memory store enforces none, so these tests make it refuse the way such a store does.
 */
describe("KerangkaServer: a refused reference is the caller's error", () => {
  const port = 4020;
  const baseUrl = `http://localhost:${port}`;
  const store = new MemoryStore();
  let server: KerangkaServer;
  let refuse: "none" | "missing-target" | "in-use" | "other" = "none";

  const realCreate = store.create.bind(store);
  const realDelete = store.delete.bind(store);
  store.create = ((entity: string, record: Record<string, unknown>, options?: Parameters<typeof realCreate>[2]) => {
    if (entity === "Invoice" && refuse === "missing-target") {
      return Promise.reject(new ReferenceConstraintError("missing-target", "Invoice", "INV-1"));
    }
    if (entity === "Invoice" && refuse === "other") return Promise.reject(new Error("the disk is full"));
    return realCreate(entity, record, options);
  }) as typeof store.create;
  store.delete = ((entity: string, id: string | number, options?: Parameters<typeof realDelete>[2]) => {
    if (entity === "Customer" && refuse === "in-use") {
      return Promise.reject(new ReferenceConstraintError("in-use", "Customer", String(id)));
    }
    return realDelete(entity, id, options);
  }) as typeof store.delete;

  beforeAll(async () => {
    server = new KerangkaServer(kir, {
      devActor: { id: "dev-user", roles: kir.roles ?? [] },
      port,
      store,
      quiet: true,
    });
    await server.start();
    const created = await fetch(`${baseUrl}/api/customer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "cust-1", name: "Acme", email: "billing@acme.example" }),
    });
    expect(created.status).toBe(201);
  });

  afterAll(async () => {
    await server.stop();
  });

  const post = () =>
    fetch(`${baseUrl}/api/invoice`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        number: "INV-1",
        customer: "cust-1",
        issuedOn: "2026-01-01",
        dueDate: "2026-02-01",
        status: "draft",
        lines: [{ description: "Consulting", qty: 1, unitPrice: 100 }],
      }),
    });

  it("answers a reference to nothing with 422 REFERENCE_NOT_FOUND", async () => {
    refuse = "missing-target";
    const res = await post();
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const problem = await res.json();
    expect(problem.code).toBe("REFERENCE_NOT_FOUND");
    expect(problem.type).toBe("https://kerangka.dev/errors/REFERENCE_NOT_FOUND");
    expect(problem.detail).toBe("A reference on a record of Invoice points to a record that does not exist.");
  });

  it("answers a delete of a record still in use with 409 REFERENCE_IN_USE", async () => {
    refuse = "in-use";
    const res = await fetch(`${baseUrl}/api/customer/cust-1`, { method: "DELETE" });
    expect(res.status).toBe(409);
    const problem = await res.json();
    expect(problem.code).toBe("REFERENCE_IN_USE");
    expect(problem.detail).toBe("Customer 'cust-1' is still referenced by other records and cannot be deleted.");
  });

  it("still answers any other store failure with 500", async () => {
    refuse = "other";
    const res = await post();
    expect(res.status).toBe(500);
    const problem = await res.json();
    expect(problem.code).toBe("INTERNAL_ERROR");
  });

  it("answers normally when the store refuses nothing", async () => {
    refuse = "none";
    const res = await post();
    expect(res.status).toBe(201);
  });
});
