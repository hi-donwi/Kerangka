import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { compile } from "@kerangka/compiler";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "unique-errors",
  entities: {
    // `code` is the first unique field, so it is the key of a Contact; `email` is a constraint.
    Contact: { fields: { code: "string! unique", email: "string unique", name: "string!" } },
    Note: { fields: { title: "string!" } },
  },
} as never);

/**
 * A value that is already taken is the caller's conflict, not a fault of the server: the in-memory
 * store, which `kerangka dev` uses by default, answers it the way a database with a unique
 * constraint does. Before this it replaced the record, and a generated id could repeat.
 */
describe("KerangkaServer: a repeated key or unique value is a conflict", () => {
  const port = 4030;
  const baseUrl = `http://localhost:${port}`;
  let server: KerangkaServer;

  beforeAll(async () => {
    server = new KerangkaServer(kir, {
      devActor: { id: "dev-user", roles: kir.roles ?? [] },
      port,
      quiet: true,
    });
    await server.start();
  });

  afterAll(async () => {
    await server.stop();
  });

  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it("answers a second record with the same key with 409 NOT_UNIQUE and keeps the first", async () => {
    expect((await send("POST", "/api/Contact", { code: "ada", email: "ada@example.com", name: "Ada" })).status).toBe(201);

    const res = await send("POST", "/api/Contact", { code: "ada", email: "other@example.com", name: "Again" });
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const problem = await res.json();
    expect(problem.code).toBe("NOT_UNIQUE");
    expect(problem.type).toBe("https://kerangka.dev/errors/NOT_UNIQUE");
    expect(problem.errors).toEqual([expect.objectContaining({ field: "code", code: "NOT_UNIQUE" })]);

    const kept = await (await send("GET", "/api/Contact/ada")).json();
    expect(kept.name).toBe("Ada");
  });

  it("answers a repeated unique field with 409 NOT_UNIQUE naming the field", async () => {
    const res = await send("POST", "/api/Contact", { code: "grace", email: "ada@example.com", name: "Grace" });
    expect(res.status).toBe(409);
    const problem = await res.json();
    expect(problem.code).toBe("NOT_UNIQUE");
    expect(problem.errors).toEqual([expect.objectContaining({ field: "email" })]);
    expect((await send("GET", "/api/Contact/grace")).status).toBe(404);
  });

  it("answers an update that takes a value another record holds with 409 NOT_UNIQUE", async () => {
    expect((await send("POST", "/api/Contact", { code: "grace", email: "grace@example.com", name: "Grace" })).status).toBe(201);
    const res = await send("PUT", "/api/Contact/grace", { email: "ada@example.com" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_UNIQUE");
    expect((await (await send("GET", "/api/Contact/grace")).json()).email).toBe("grace@example.com");
  });

  it("gives every record created without a key its own key, even in the same millisecond", async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => send("POST", "/api/Note", { title: `note ${i}` }))
    );
    expect(results.map((r) => r.status)).toEqual(Array(25).fill(201));
    const ids = (await Promise.all(results.map((r) => r.json()))).map((n) => n.id);
    expect(new Set(ids).size).toBe(25);
    const list = await (await send("GET", "/api/Note")).json();
    expect(list).toHaveLength(25);
  });
});
