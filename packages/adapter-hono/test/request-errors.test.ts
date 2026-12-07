import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "../src/index.js";

/**
 * What the caller did wrong is answered as that.
 *
 * Two kinds of request the Hono adapter used to get wrong. A write that points at a record that
 * does not exist, and a delete of a record that others point to, reached the generic error handler
 * and answered `500 INTERNAL_ERROR`: the in-memory store enforces references by default, and only
 * the Node server mapped the error. And a body that was not JSON read as `{}`, so a broken request
 * answered `422` for the fields it seemed to lack, or ran an action as if it had no input.
 */
const model = compile({
  kerangka: "0.1",
  app: "request-errors",
  entities: {
    Contact: { fields: { name: "string!" } },
    Appointment: {
      fields: { title: "string!", contact: "ref(Contact)" },
      actions: { confirm: { run: { title: "'Confirmed'" } } },
    },
  },
} as never);

const send = async (
  app: ReturnType<typeof createKerangkaHonoApp>,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON: the assertions on `json` will say so
  }
  return { status: res.status, json, contentType: res.headers.get("content-type") ?? "" };
};

describe("references on the in-memory store", () => {
  it("answers 422 REFERENCE_NOT_FOUND for a create that points at nothing", async () => {
    const app = createKerangkaHonoApp(model);
    const res = await send(app, "POST", "/api/Appointment", { title: "Dentist", contact: "nope" });
    expect(res.status).toBe(422);
    expect(res.json.code).toBe("REFERENCE_NOT_FOUND");
    expect(res.json.title).toBe("Reference Not Found");
    expect(res.contentType).toContain("application/problem+json");
  });

  it("answers 422 REFERENCE_NOT_FOUND for an update that points at nothing", async () => {
    const app = createKerangkaHonoApp(model);
    const contact = (await send(app, "POST", "/api/Contact", { name: "Ani" })).json;
    const appointment = (await send(app, "POST", "/api/Appointment", { title: "Dentist", contact: contact.id })).json;
    const res = await send(app, "PUT", `/api/Appointment/${appointment.id}`, { contact: "nope" });
    expect(res.status).toBe(422);
    expect(res.json.code).toBe("REFERENCE_NOT_FOUND");
  });

  it("answers 409 REFERENCE_IN_USE for a delete of a record that others point to", async () => {
    const app = createKerangkaHonoApp(model);
    const contact = (await send(app, "POST", "/api/Contact", { name: "Ani" })).json;
    await send(app, "POST", "/api/Appointment", { title: "Dentist", contact: contact.id });
    const res = await send(app, "DELETE", `/api/Contact/${contact.id}`);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("REFERENCE_IN_USE");
    expect(res.json.title).toBe("Reference In Use");
  });

  it("still accepts a reference to a record that exists", async () => {
    const app = createKerangkaHonoApp(model);
    const contact = (await send(app, "POST", "/api/Contact", { name: "Ani" })).json;
    const res = await send(app, "POST", "/api/Appointment", { title: "Dentist", contact: contact.id });
    expect(res.status).toBe(201);
  });
});

describe("a request body that is not a JSON object", () => {
  it("answers 400 INVALID_JSON for text that is not JSON, on every route that reads a body", async () => {
    const app = createKerangkaHonoApp(model);
    const contact = (await send(app, "POST", "/api/Contact", { name: "Ani" })).json;
    const appointment = (await send(app, "POST", "/api/Appointment", { title: "Dentist", contact: contact.id })).json;

    const create = await send(app, "POST", "/api/Contact", "{oops");
    const update = await send(app, "PUT", `/api/Appointment/${appointment.id}`, "{oops");
    const action = await send(app, "POST", `/api/Appointment/${appointment.id}/actions/confirm`, "{oops");
    const tool = await send(app, "POST", "/api/mcp/call", "{oops");

    for (const res of [create, update, action, tool]) {
      expect(res.status).toBe(400);
      expect(res.json.code).toBe("INVALID_JSON");
      expect(res.contentType).toContain("application/problem+json");
    }
  });

  it("answers 400 INVALID_BODY for JSON that is not an object", async () => {
    const app = createKerangkaHonoApp(model);
    for (const body of ["[1,2]", "\"text\"", "42", "null"]) {
      const res = await send(app, "POST", "/api/Contact", body);
      expect(res.status).toBe(400);
      expect(res.json.code).toBe("INVALID_BODY");
    }
  });

  it("does not run an action whose body was not valid JSON", async () => {
    const app = createKerangkaHonoApp(model);
    const contact = (await send(app, "POST", "/api/Contact", { name: "Ani" })).json;
    const appointment = (await send(app, "POST", "/api/Appointment", { title: "Dentist", contact: contact.id })).json;
    await send(app, "POST", `/api/Appointment/${appointment.id}/actions/confirm`, "{oops");
    const read = await send(app, "GET", `/api/Appointment/${appointment.id}`);
    expect(read.json.title).toBe("Dentist");
  });

  it("answers 400 before the idempotency gate keeps the request", async () => {
    const app = createKerangkaHonoApp(model);
    const res = await send(app, "POST", "/api/Contact", "{oops", { "Idempotency-Key": "k-1" });
    expect(res.status).toBe(400);
    const retry = await send(app, "POST", "/api/Contact", { name: "Ani" }, { "Idempotency-Key": "k-1" });
    expect(retry.status).toBe(201);
  });

  it("still reads an empty body as an empty object, so a create answers 422 with the missing fields", async () => {
    const app = createKerangkaHonoApp(model);
    const res = await send(app, "POST", "/api/Contact", "");
    expect(res.status).toBe(422);
    expect(res.json.code).toBe("INPUT_INVALID");
  });
});

describe("keys and unique fields on the in-memory store", () => {
  const unique = compile({
    kerangka: "0.1",
    app: "unique-errors",
    entities: {
      Contact: { fields: { code: "string! unique", email: "string unique", name: "string!" } },
      Note: { fields: { title: "string!" } },
    },
  } as never);

  it("answers a second record with the same key with 409 NOT_UNIQUE and keeps the first", async () => {
    const app = createKerangkaHonoApp(unique, { devActor: { id: "dev", roles: [] } } as never);
    expect((await send(app, "POST", "/api/Contact", { code: "ada", email: "ada@example.com", name: "Ada" })).status).toBe(201);

    const again = await send(app, "POST", "/api/Contact", { code: "ada", email: "x@example.com", name: "Again" });
    expect(again.status).toBe(409);
    expect(again.contentType).toContain("application/problem+json");
    expect(again.json.code).toBe("NOT_UNIQUE");
    expect(again.json.title).toBe("Not Unique");
    expect(again.json.errors).toEqual([expect.objectContaining({ field: "code", code: "NOT_UNIQUE" })]);
    expect((await send(app, "GET", "/api/Contact/ada")).json.name).toBe("Ada");
  });

  it("answers a repeated unique field on a create and on an update with 409 NOT_UNIQUE", async () => {
    const app = createKerangkaHonoApp(unique, { devActor: { id: "dev", roles: [] } } as never);
    await send(app, "POST", "/api/Contact", { code: "ada", email: "ada@example.com", name: "Ada" });
    await send(app, "POST", "/api/Contact", { code: "grace", email: "grace@example.com", name: "Grace" });

    const created = await send(app, "POST", "/api/Contact", { code: "alan", email: "ada@example.com", name: "Alan" });
    expect(created.status).toBe(409);
    expect(created.json.errors).toEqual([expect.objectContaining({ field: "email" })]);

    const updated = await send(app, "PUT", "/api/Contact/grace", { email: "ada@example.com" });
    expect(updated.status).toBe(409);
    expect(updated.json.code).toBe("NOT_UNIQUE");
  });

  it("keeps every record when ids are generated after a delete", async () => {
    const app = createKerangkaHonoApp(unique, { devActor: { id: "dev", roles: [] } } as never);
    const a = await send(app, "POST", "/api/Note", { title: "a" });
    const b = await send(app, "POST", "/api/Note", { title: "b" });
    await send(app, "DELETE", `/api/Note/${a.json.id}`);
    const c = await send(app, "POST", "/api/Note", { title: "c" });
    expect(c.json.id).not.toBe(b.json.id);
    expect((await send(app, "GET", "/api/Note")).json.total).toBe(2);
    expect((await send(app, "GET", `/api/Note/${b.json.id}`)).json.title).toBe("b");
  });
});
