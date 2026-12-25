import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { compile, generateOpenAPI, OPERATIONAL_ROUTES } from "@kerangka/compiler";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "orders",
  types: { Address: { fields: { city: "string!", zip: { type: "string", min: 5, max: 5 } } } },
  entities: {
    Customer: { key: "email", fields: { email: "email!", name: { type: "string!", description: "Legal name" } } },
    Line: { embedded: true, fields: { sku: "string!", qty: { type: "int!", min: 1 } } },
    Order: {
      fields: {
        id: "string",
        number: "string! unique",
        customer: "ref(Customer)!",
        total: "decimal(12,2)!",
        due: "date!",
        lines: { type: "list(Line)!", min: 1 },
        shipTo: "Address!",
        state: "enum(draft, sent, paid) = draft",
        note: { type: "string", max: 40 },
        urgent: "bool",
      },
      permissions: {
        create: ["clerk", "admin"],
        read: { admin: true, clerk: "state == 'draft'" },
        update: ["clerk"],
        delete: [],
      },
      workflow: {
        field: "state",
        initial: "draft",
        states: ["draft", "sent", "paid"],
        transitions: {
          send: { from: "draft", to: "sent", roles: ["clerk"] },
          pay: { from: "sent", to: "paid", when: "total > 0" },
        },
      },
      actions: { annotate: { roles: ["clerk"], input: { text: "string!" }, run: { note: "input.text" } }, retire: { roles: [], run: { note: "null" } } },
    },
  },
  queries: { urgent: { from: "Order", where: "urgent == true", select: ["number", "total"], pageSize: 5 } },
} as never);

/** Routes of the Hono app that are not about the model, so its document leaves them out. */
const HONO_UNDOCUMENTED = new Set([
  "GET /health", "GET /livez", "GET /openapi.json", "GET /docs", "GET /schema.graphql", "GET /api/mcp/tools",
  "POST /api/mcp/call", "GET /uidl", "GET /uidl/:docId", "GET /screens", "GET /screens/:viewId",
  "GET /screens/:viewId/:id",
]);

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const actor = { "X-Actor-Id": "u1", "X-Actor-Roles": "clerk,admin" };

type Call = (path: string, init?: RequestInit) => Promise<Response>;
type Operation = Record<string, any>;

const operations = (document: Record<string, any>) =>
  Object.entries(document.paths as Record<string, Record<string, Operation>>).flatMap(([path, item]) =>
    METHODS.filter((method) => item[method]).map((method) => ({ path, method, operation: item[method]! })));

const exampleOf = (operation: Operation): any =>
  (operation.requestBody?.content["application/json"] as { example: unknown } | undefined)?.example;

/** A route that no host has: Hono answers in plain text, `KerangkaServer` says no route matches. */
async function noRoute(response: Response): Promise<boolean> {
  if (response.status === 405) return true;
  if (response.status !== 404) return false;
  const text = await response.text();
  return !text.startsWith("{") || /No matching route|^Route '/.test((JSON.parse(text) as { detail: string }).detail);
}

const server = new KerangkaServer(kir, { port: 0, quiet: true });
const app = createKerangkaHonoApp(kir, { trustContextHeaders: true });
const hosts = {
  node: ((path, init) => fetch(`http://localhost:${server.port}${path}`, init)) as Call,
  hono: ((path, init) => Promise.resolve(app.request(path, init))) as Call,
};
const served = async (host: "node" | "hono") => (await (await hosts[host]("/openapi.json")).json()) as Record<string, any>;

beforeAll(async () => { await server.start(); });
afterAll(async () => { await server.stop(); });

describe.each(["node", "hono"] as const)("the API document and the %s host", (host) => {
  const call = hosts[host];
  const send = (method: string, path: string, body?: unknown) =>
    call(path, {
      method: method.toUpperCase(),
      headers: { ...actor, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("accepts every documented example of a create", async () => {
    const document = await served(host);
    const created = new Map<string, string>();
    // In the order of the model, which names a record before it is referred to.
    for (const [entity, definition] of Object.entries(kir.entities)) {
      if (definition.embedded) continue;
      const path = `/api/${entity.toLowerCase()}`;
      const example = { ...exampleOf(document.paths[path].post) };
      for (const [name, field] of Object.entries(definition.fields)) {
        if (field.type === "ref" && name in example) example[name] = created.get(field.target!);
      }
      const response = await send("post", path, example);
      const body = (await response.json()) as { id: string };
      expect(response.status, JSON.stringify(body)).toBe(201);
      created.set(entity, body.id);
    }
  });

  it("has a route behind each operation", async () => {
    const document = await served(host);
    for (const { path, method, operation } of operations(document)) {
      // The event stream stays open, and the operational routes have their own tests.
      if (path.endsWith("/events") || OPERATIONAL_ROUTES.some((route) => route.path === path)) continue;
      const route = `${method} ${path}`;
      const response = await send(method, path.replace("{id}", "missing"), exampleOf(operation) ?? (method === "get" ? undefined : {}));
      expect(await noRoute(response), route).toBe(false);
    }
  });

  it("resolves every reference and names each operation once", async () => {
    const document = await served(host);
    const ids = operations(document).map(({ operation }) => operation.operationId as string);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [, pointer] of JSON.stringify(document).matchAll(/"\$ref":"#\/([^"]+)"/g)) {
      const target = pointer!.split("/").reduce<any>((node, key) => node?.[key], document);
      expect(target, pointer).toBeDefined();
    }
  });
});

describe("the other way round", () => {
  it("documents each route of the Hono app that is about the model", async () => {
    const document = await served("hono");
    const documented = new Set(operations(document).map(({ path, method }) => `${method} ${path}`));
    for (const { method, path } of app.routes) {
      if (method === "ALL" || HONO_UNDOCUMENTED.has(`${method} ${path}`)) continue;
      // The route `/api/:entity/...` stands for one path of the document for each name.
      const shape = new RegExp(`^${method.toLowerCase()} ${path.replace(/:id/g, "\\{id\\}").replace(/:\w+/g, "[^/{]+")}$`);
      expect([...documented].some((route) => shape.test(route)), `${method} ${path}`).toBe(true);
    }
  });

  it("documents each entity route that KerangkaServer answers", async () => {
    const document = await served("node");
    const documented = new Set(operations(document).map(({ path, method }) => `${method} ${path}`));
    const paths = ["/api/order", "/api/order/{id}", "/api/order/queries/urgent", "/api/order/{id}/transitions/send"];
    for (const name of ["send", "pay", "annotate"]) paths.push(`/api/order/{id}/actions/${name}`);
    for (const path of paths) {
      for (const method of METHODS) {
        const response = await hosts.node(path.replace("{id}", "missing"), {
          method: method.toUpperCase(),
          headers: { ...actor, "Content-Type": "application/json" },
          ...(method === "get" ? {} : { body: "{}" }),
        });
        if (!(await noRoute(response))) expect(documented, `${method} ${path}`).toContain(`${method} ${path}`);
      }
    }
  });

  it("says who may call, and names the actor headers where the answer depends on them", () => {
    const paths = (generateOpenAPI(kir) as any).paths;
    expect(paths["/api/order"].post["x-kerangka-access"]).toEqual({ access: "roles", roles: ["clerk", "admin"] });
    expect(paths["/api/order"].get["x-kerangka-access"]).toEqual({ access: "roles", roles: ["admin"], conditionalRoles: ["clerk"] });
    expect(paths["/api/order/{id}"].get["x-kerangka-access"]).toEqual({ access: "roles", roles: ["admin"], conditionalRoles: ["clerk"] });
    expect(paths["/api/order/{id}"].delete["x-kerangka-access"]).toEqual({ access: "none" });
    expect(paths["/api/order/{id}/actions/pay"].post["x-kerangka-access"]).toEqual({ access: "open", guard: true });
    expect(paths["/api/order/{id}/actions/pay"].post.security).toBeUndefined();
    expect(paths["/api/order/{id}/actions/retire"].post["x-kerangka-access"]).toEqual({ access: "none" });
    expect(paths["/api/order"].post.security).toEqual([{ ActorId: [], ActorRoles: [] }]);
    expect(paths["/api/customer"].post.security).toBeUndefined();
    expect(paths["/api/order"].post.description).toContain("Who may call it: a caller with one of the roles `clerk`, `admin`.");
    expect(paths["/api/order/{id}"].get.description).toContain(
      "Who may call it: a caller with the role `admin`. Also the role `clerk`, only for the records that a condition allows."
    );
    // The text of a condition or a guard is for no one who only has the document.
    expect(JSON.stringify(paths)).not.toMatch(/state == 'draft'|total > 0/);
  });

  it("says where a change may be answered with the key alone", () => {
    const { paths } = generateOpenAPI(kir) as any;
    const answer = (path: string, method: string, status = "200") => paths[path][method].responses[status].content["application/json"].schema;
    const whole = { $ref: "#/components/schemas/Order" };
    const key = { type: "object", required: ["id"], additionalProperties: false };

    // A clerk reads drafts only, and `pay` is open to a caller who reads nothing.
    expect(answer("/api/order", "post", "201")).toMatchObject({ anyOf: [whole, key] });
    expect(answer("/api/order/{id}", "put")).toMatchObject({ anyOf: [whole, key] });
    const paid = answer("/api/order/{id}/actions/pay", "post").properties;
    expect(paid.record).toMatchObject({ anyOf: [whole, key] });
    expect(paid.events.items.required).not.toContain("data");

    expect(answer("/api/order/{id}", "get")).toEqual(whole);
    // Nobody runs `retire`, and everyone reads a customer.
    const retired = answer("/api/order/{id}/actions/retire", "post").properties;
    expect(retired.record).toMatchObject(whole);
    expect(retired.events.items.required).toContain("data");
    expect(answer("/api/customer", "post", "201")).toEqual({ $ref: "#/components/schemas/Customer" });
  });

  it("names the security schemes that it is given", () => {
    const named = generateOpenAPI(kir, { securitySchemes: { Session: { type: "apiKey", in: "cookie", name: "s" } } }) as any;
    expect(named.paths["/api/order"].post.security).toEqual([{ Session: [] }]);
    expect(Object.keys(named.components.securitySchemes)).toEqual(["Session"]);
  });
});
