/**
 * What the Hono adapter does with a request before any rule of the model is asked (ADR-0056). The
 * write boundary itself is tested over both servers in `packages/server/test/write-boundary.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { MemoryStore } from "@kerangka/ports";
import { createKerangkaHonoApp, encodeCursor, MemoryIdempotencyStore } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "hono-request-safety",
  entities: { Note: { fields: { text: "string!", rank: "int = 1" } } },
  queries: { ranked: { from: "Note", orderBy: ["rank"] } },
} as never);

const json = { "Content-Type": "application/json" };
const post = (key: string | undefined, body: unknown) => ({
  method: "POST",
  headers: { ...json, ...(key ? { "Idempotency-Key": key } : {}) },
  body: JSON.stringify(body),
});

describe("the Hono adapter", () => {
  it("frees an Idempotency-Key when the request it came with was refused", async () => {
    const app = createKerangkaHonoApp(kir, { store: new MemoryStore(undefined, declaredStoreRules(kir)) });
    const attempts: Array<[string, RequestInit, RequestInit]> = [
      ["/api/note", post("K1", {}), post("K1", { id: "n-1", text: "Now" })],
      ["/api/note", post("K2", { id: "n-2", text: "x", nope: 1 }), post("K2", { id: "n-2", text: "x" })],
    ];
    for (const [path, refused, accepted] of attempts) {
      expect((await app.request(path, refused)).status).toBe(422);
      expect((await app.request(path, accepted)).status).toBe(201);
    }
    const put = (body: unknown) => ({ ...post("K3", body), method: "PUT" });
    expect((await app.request("/api/note/n-3", put({ text: "y" }))).status).toBe(404);
    expect((await app.request("/api/note", post(undefined, { id: "n-3", text: "z" }))).status).toBe(201);
    expect((await app.request("/api/note/n-3", put({ text: "y" }))).status).toBe(200);
  });

  it("refuses a body past the limit", async () => {
    const store = new MemoryStore();
    const app = createKerangkaHonoApp(kir, { store, maxBodyBytes: 200 });
    const res = await app.request("/api/note", post(undefined, { id: "big", text: "x".repeat(500) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE", status: 413 });
    expect(await store.get("Note", "big")).toBeNull();
  });

  it("checks the sort and the offset a cursor carries, which any client can write", async () => {
    const store = new SqliteStore({ kir });
    store.initSchema();
    const app = createKerangkaHonoApp(kir, { store });
    const cursors = [
      { sort: { '(select/**/1)"': "asc" as const }, last: {}, offset: 0 },
      { last: {}, offset: -1 },
      { last: {}, offset: 1.5 },
    ];
    for (const cursor of cursors) {
      for (const path of ["/api/note", "/api/note/queries/ranked"]) {
        const res = await app.request(`${path}?cursor=${encodeCursor(cursor)}`);
        expect(res.status, `${path} ${JSON.stringify(cursor)}`).toBe(400);
      }
    }
    const direction = encodeCursor({ sort: { text: "asc; drop table note" as never }, last: {}, offset: 0 });
    expect((await app.request(`/api/note?cursor=${direction}`)).status).toBe(400);
  });
});

describe("the memory idempotency store", () => {
  const answer = (body: unknown) => ({ status: 201, headers: {}, body, timestamp: 0 });

  it("holds no more answers than it was told to, and never drops a request in flight", () => {
    const store = new MemoryIdempotencyStore(60_000, 3);
    expect(store.begin("running", "f").kind).toBe("new");
    for (const key of ["a", "b", "c", "d"]) {
      expect(store.begin(key, "f").kind).toBe("new");
      store.complete(key, answer(key));
    }
    expect(store.begin("running", "f").kind).toBe("in-flight");
    expect(store.get("a")).toBeNull();
    expect(store.get("d")).toMatchObject({ body: "d" });
  });
});
