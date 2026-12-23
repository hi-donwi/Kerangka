/**
 * A model that declares `multitenancy`, driven end to end (ADR-0031).
 *
 * Over SQLite the tenant came back under its column's name, `tenant_id`, while the engine's read
 * filter asks for the model's field, so a record was created and then refused to the tenant that
 * owns it. A model naming the field anything but `tenantId` failed the same way on every store.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, declaredStoreRules, type KIRDocument } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const inventory = compile(fs.readFileSync(path.resolve(here, "../../../examples/inventory.kerangka.json"), "utf-8"));

const custom = compile({
  kerangka: "0.1",
  app: "custom-tenant-field",
  multitenancy: { strategy: "discriminator", field: "orgId" },
  entities: { Task: { fields: { title: "string!" } } },
} as never);

const trait = compile({
  kerangka: "0.1",
  app: "trait-tenant",
  entities: { Task: { traits: ["std:tenantScoped"], fields: { title: "string!" } } },
} as never);

const models: Array<[string, KIRDocument, string, string, Record<string, unknown>, string]> = [
  ["examples/inventory", inventory, "StockItem", "S-1", { sku: "S-1", name: "Bolt", quantity: 5 }, "tenantId"],
  ["a custom tenant field", custom, "Task", "t-1", { id: "t-1", title: "One" }, "orgId"],
  ["the std tenant trait", trait, "Task", "t-1", { id: "t-1", title: "One" }, "tenantId"],
];

const stores: Array<[string, (kir: KIRDocument) => StorePort]> = [
  ["memory", (kir) => new MemoryStore(undefined, declaredStoreRules(kir))],
  [
    "sqlite",
    (kir) => {
      const store = new SqliteStore({ kir });
      store.initSchema();
      return store;
    },
  ],
  ["sqlite without a schema", (kir) => new SqliteStore({ kir })],
];

let nextPort = 4160;
const cases = models.flatMap((model) => stores.flatMap((store) => (["node", "hono"] as const).map((surface) => ({ model, store, surface }))));

describe.each(cases.map((c) => [`${c.model[0]} over ${c.store[0]} through ${c.surface}`, c] as const))("%s", (_label, { model, store, surface }) => {
  const [, kir, entity, id, record, tenantField] = model;
  let send: (method: string, path: string, tenant: string, body?: unknown) => Promise<Response>;
  let stop: () => Promise<void> = async () => undefined;

  beforeAll(async () => {
    const init = (method: string, tenant: string, body?: unknown) => ({
      method,
      headers: { "Content-Type": "application/json", "X-Tenant-Id": tenant, "X-Actor-Id": "u-1", "X-Actor-Roles": (kir.roles ?? []).join(",") },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (surface === "node") {
      const port = nextPort++;
      const server = new KerangkaServer(kir, { port, store: store[1](kir), quiet: true });
      await server.start();
      stop = () => server.stop();
      send = (method, route, tenant, body) => fetch(`http://localhost:${port}${route}`, init(method, tenant, body));
    } else {
      const app = createKerangkaHonoApp(kir, { store: store[1](kir), trustContextHeaders: true });
      send = async (method, route, tenant, body) => app.request(route, init(method, tenant, body));
    }
  });
  afterAll(() => stop());

  const rows = async (res: Response) => {
    const body = (await res.json()) as unknown[] | { items: unknown[] };
    return Array.isArray(body) ? body : body.items;
  };

  it("gives a tenant its own records and no one else's", async () => {
    const cost = entity === "StockItem" ? { unitCost: "2.50" } : {};
    const created = await send("POST", `/api/${entity}`, "acme", { ...record, ...cost });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ ...record, [tenantField]: "acme" });

    const read = await send("GET", `/api/${entity}/${id}`, "acme");
    expect(read.status).toBe(200);
    expect(await rows(await send("GET", `/api/${entity}`, "acme"))).toHaveLength(1);

    expect(await rows(await send("GET", `/api/${entity}`, "globex"))).toHaveLength(0);
    expect((await send("GET", `/api/${entity}/${id}`, "globex")).status).not.toBe(200);
    expect((await send("PUT", `/api/${entity}/${id}`, "globex", {})).status).not.toBe(200);
    expect((await send("DELETE", `/api/${entity}/${id}`, "globex")).status).not.toBe(204);
    expect((await send("PUT", `/api/${entity}/${id}`, "acme", { [tenantField]: "globex" })).status).toBe(403);

    const whole = (await read.json()) as Record<string, unknown>;
    expect((await send("PUT", `/api/${entity}/${id}`, "acme", whole)).status).toBe(200);
    expect((await send("GET", `/api/${entity}/${id}`, "acme")).status).toBe(200);
  });
});

describe("a timer in a model with tenants", () => {
  it("runs on the record of the tenant that set it, where another has one with the same key", async () => {
    const kir = compile({
      kerangka: "0.1",
      app: "tenant-timers",
      multitenancy: { strategy: "discriminator", field: "orgId" },
      entities: {
        Order: {
          key: "number",
          fields: { number: "string!", status: "string! = 'open'" },
          workflow: { field: "status", initial: "open", transitions: { expire: { from: "open", to: "expired" } } },
        },
      },
    } as never);
    const store = new SqliteStore({ kir });
    store.initSchema();
    for (const tenantId of ["a", "b"]) await store.create("Order", { number: "1", status: "open" }, { tenantId });
    const server = new KerangkaServer(kir, { store, quiet: true });
    await server.scheduler.scheduleAt("Order.expire", new Date(0), {}, { target: "1", action: "Order.expire", tenantId: "b" });
    for (const job of await server.scheduler.getDueJobs()) await server.executeScheduledJob(job);

    const status = async (tenantId: string) => (await store.get<Record<string, unknown>>("Order", "1", { tenantId }))?.status;
    expect([await status("a"), await status("b")]).toEqual(["open", "expired"]);
  });
});
