import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { PostgresStore, type PostgresExecutor } from "@kerangka/adapter-postgres";
import { SqliteStore } from "@kerangka/adapter-sqlite";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { Pool } from "pg";
import { KerangkaServer, SessionStore } from "../src/index.js";

/**
 * Many requests for one record at the same time (ADR-0058).
 *
 * An action reads the record, computes the next one and writes it. Two that read the same record
 * wrote over each other, so of a hundred `qty + 1` only a few were counted, and a transition that
 * may happen once happened for everyone who asked in time, each with its own event.
 */
const connectionString = process.env.KERANGKA_POSTGRES_URL;
const SCHEMA = "concurrent_requests";

const kir = compile({
  kerangka: "0.1",
  app: "concurrent-requests",
  roles: ["staff"],
  entities: {
    Counter: {
      fields: { id: "string!", qty: "int! = 0", state: "string! = 'open'", note: "text", owner: "string" },
      permissions: { create: ["staff"], read: ["staff"], update: ["staff"] },
      readFilter: "owner == null || owner == actor.id",
      workflow: { field: "state", initial: "open", transitions: { close: { from: "open", to: "closed", emit: ["CounterClosed"] } } },
      actions: { bump: { roles: ["staff"], input: { by: "int! >= 1" }, run: { qty: "qty + input.by" } } },
    },
  },
} as never);

/** Answers after a turn of the event loop, as a store on the network does: requests overlap in it. */
class SlowMemoryStore extends MemoryStore {
  override async get<T = Record<string, unknown>>(...args: Parameters<MemoryStore["get"]>): Promise<T | null> {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return super.get<T>(...args);
  }
}

const stores: Array<{ name: string; skip?: boolean; open: () => Promise<{ store: StorePort; close?: () => Promise<void> }> }> = [
  { name: "memory", open: async () => ({ store: new SlowMemoryStore(undefined, declaredStoreRules(kir)) }) },
  {
    name: "sqlite",
    open: async () => {
      const store = new SqliteStore({ kir });
      store.initSchema();
      return { store };
    },
  },
  {
    name: "a postgres pool",
    skip: !connectionString,
    open: async () => {
      const pool = new Pool({ connectionString, max: 4, options: `-c search_path=${SCHEMA}` });
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
      const store = new PostgresStore({ kir, executor: pool as unknown as PostgresExecutor });
      await store.initSchema();
      return {
        store,
        close: async () => {
          await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
          await pool.end();
        },
      };
    },
  },
];

const headers = { "Content-Type": "application/json", "X-Actor-Id": "u-1", "X-Actor-Roles": "staff" };
const surfaces = ["node", "hono"] as const;
let nextPort = 4260;

for (const { name, skip, open } of stores) {
  describe.skipIf(skip ?? false).each(surfaces.map((surface) => [surface] as const))(`many requests at once over ${name}, through %s`, (surface) => {
    let send: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
    /** A page of the list. The Node server answers with the records alone, the Hono adapter with the total too. */
    let listed: (query: string) => Promise<{ items: Array<{ id: string }>; total?: number }>;
    let store: StorePort;
    let session: SessionStore | undefined;
    const transitions = surface === "node" ? "actions" : "transitions";
    const stops: Array<() => Promise<void>> = [];

    beforeAll(async () => {
      const opened = await open();
      store = opened.store;
      let ask: (path: string, init: RequestInit) => Promise<Response>;
      if (surface === "node") {
        const port = nextPort++;
        session = new SessionStore();
        const server = new KerangkaServer(kir, { port, store, session, quiet: true });
        await server.start();
        stops.push(() => server.stop());
        ask = (path, init) => fetch(`http://localhost:${port}${path}`, init);
      } else {
        const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
        ask = async (path, init) => app.request(path, init);
      }
      if (opened.close) stops.push(opened.close);
      send = async (method, path, body) => {
        const res = await ask(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: res.status, body: await res.json().catch(() => undefined) };
      };
      listed = async (query) => {
        const { body } = await send("GET", `/api/Counter?${query}`);
        return surface === "node" ? { items: body } : body;
      };
    });

    afterAll(async () => {
      for (const stop of stops) await stop();
    });

    const fresh = async (id: string) => expect((await send("POST", "/api/Counter", { id })).status).toBe(201);
    const stored = async (id: string) => (await store.get<Record<string, unknown>>("Counter", id))!;

    it("counts every one of many actions", async () => {
      await fresh("bumped");
      const answers = await Promise.all(
        Array.from({ length: 40 }, () => send("POST", "/api/Counter/bumped/actions/bump", { by: 1 }))
      );
      expect(answers.map(({ status }) => status)).toEqual(Array(40).fill(200));
      expect((await stored("bumped")).qty).toBe(40);
    });

    it("lets a transition that may happen once happen once", async () => {
      await fresh("closed");
      const answers = await Promise.all(Array.from({ length: 12 }, () => send("POST", `/api/Counter/closed/${transitions}/close`, {})));
      const statuses = answers.map(({ status }) => status).sort();
      expect(statuses[0]).toBe(200);
      expect(statuses.slice(1).every((status) => status >= 400 && status < 500)).toBe(true);
      expect((await stored("closed")).state).toBe("closed");
      if (session) {
        const closed = (await session.pending()).filter(({ event }) => event.type.endsWith("CounterClosed"));
        expect(closed).toHaveLength(1);
      }
    });

    it("keeps an edit and the actions around it", async () => {
      await fresh("edited");
      const answers = await Promise.all([
        ...Array.from({ length: 10 }, () => send("POST", "/api/Counter/edited/actions/bump", { by: 2 })),
        send("PUT", "/api/Counter/edited", { note: "seen" }),
        ...Array.from({ length: 10 }, () => send("POST", "/api/Counter/edited/actions/bump", { by: 2 })),
      ]);
      expect(answers.map(({ status }) => status)).toEqual(Array(21).fill(200));
      expect(await stored("edited")).toMatchObject({ qty: 40, note: "seen" });
    });

    // The Hono adapter's tools run a record the caller sends, and store nothing.
    it.runIf(surface === "node")("runs a tool's action as it runs the route's, with what follows from it", async () => {
      await fresh("tool");
      const call = (tool: string, args: Record<string, unknown> = {}) =>
        send("POST", "/api/mcp/call", { name: tool, arguments: { id: "tool", actorId: "u-1", roles: ["staff"], ...args } });
      const answers = await Promise.all(Array.from({ length: 10 }, () => call("action_counter_bump", { by: 1 })));
      expect(answers.filter(({ body }) => body.isError)).toEqual([]);
      expect((await stored("tool")).qty).toBe(10);
      await Promise.all(Array.from({ length: 5 }, () => call("transition_counter_close")));
      expect((await stored("tool")).state).toBe("closed");
      if (session) {
        const closed = (await session.pending()).filter(({ event }) => JSON.stringify(event).includes("tool"));
        expect(closed).toHaveLength(1);
      }
    });

    it("lists only what the caller may read, with a total that says so", async () => {
      for (let i = 0; i < 9; i++) {
        await store.create("Counter", { id: `own-${i}`, qty: 0, state: "open", owner: i % 3 === 0 ? "u-2" : "u-1", note: "mine" });
      }
      const all = await listed("note=mine&limit=100");
      expect(all.items).toHaveLength(6);
      const seen = new Set<string>();
      for (let offset = 0; offset < 6; offset += 2) {
        const page = await listed(`note=mine&limit=2&offset=${offset}`);
        expect(page.items).toHaveLength(2);
        if (page.total !== undefined) expect(page.total).toBe(6);
        for (const { id } of page.items) seen.add(id);
      }
      expect(seen.size).toBe(6);
    });
  });
}
