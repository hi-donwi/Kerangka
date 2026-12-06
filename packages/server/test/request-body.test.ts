import { describe, expect, it, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@kerangka/compiler";
import { KerangkaServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const kir = compile(
  fs.readFileSync(path.resolve(__dirname, "../../../examples/invoicing.kerangka.json"), "utf-8")
);

/**
 * A body that is not JSON, or not a JSON object, is the caller's mistake and is answered 400. It
 * used to reach the catch around every request as a plain Error and answer 500, with a JavaScript
 * message for a JSON string.
 */
describe("KerangkaServer: a request body that is not a JSON object", () => {
  const port = 4023;
  const base = `http://localhost:${port}`;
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

  const send = (method: string, url: string, body?: string) =>
    fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" }, body });

  it("answers invalid JSON on a create with 400 INVALID_JSON", async () => {
    const res = await send("POST", "/api/customer", "{ not json");
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const problem = await res.json();
    expect(problem.code).toBe("INVALID_JSON");
    expect(problem.type).toBe("https://kerangka.dev/errors/INVALID_JSON");
    expect(problem.detail).toBe("The request body is not valid JSON.");
  });

  it.each([
    ["a JSON string", '"hello"'],
    ["a JSON number", "42"],
    ["a JSON array", "[1, 2]"],
    ["JSON null", "null"],
  ])("answers %s on a create with 400 INVALID_BODY", async (_name, body) => {
    const res = await send("POST", "/api/customer", body);
    expect(res.status).toBe(400);
    const problem = await res.json();
    expect(problem.code).toBe("INVALID_BODY");
    expect(problem.detail).toBe("The request body must be a JSON object.");
    expect(JSON.stringify(problem)).not.toContain("is not a function");
  });

  it("answers invalid JSON on an update with 400, before it looks the record up", async () => {
    const res = await send("PUT", "/api/customer/nobody", "{");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_JSON");
  });

  it("answers invalid JSON on an action with 400 instead of running it with no input", async () => {
    const res = await send("POST", "/api/invoice/nobody/actions/send", "{ nope");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_JSON");
  });

  it("still treats an empty body as an empty object, so validation answers 422", async () => {
    const res = await send("POST", "/api/customer");
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("INPUT_INVALID");
  });

  it("still creates from a valid object", async () => {
    const res = await send(
      "POST",
      "/api/customer",
      JSON.stringify({ id: "cust-1", name: "Acme", email: "billing@acme.example" })
    );
    expect(res.status).toBe(201);
  });
});
