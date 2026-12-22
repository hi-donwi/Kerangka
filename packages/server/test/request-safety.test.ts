/**
 * What the Node server did with a request before any rule of the model was asked.
 *
 * - `Idempotency-Key` was looked up before the caller was known, so anyone who sent a key another
 *   caller had used was answered with that caller's record.
 * - The change stream asked for no permission and no tenant, so an anonymous client followed every
 *   tenant's records.
 * - A body was decoded chunk by chunk, so a character split across two chunks was stored as
 *   replacement marks, and was read to the end whatever its size.
 * - An internal fault was answered with its own message.
 */

import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { KerangkaServer, type ChangeEvent } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "request-safety",
  roles: ["staff"],
  multitenancy: { strategy: "discriminator", field: "tenantId" },
  entities: {
    Leave: {
      fields: { title: "string!" },
      permissions: { create: ["staff"], update: ["staff"], read: ["staff"], delete: ["staff"] },
    },
    Note: { fields: { text: "string!", ownerId: "string!" }, readFilter: "ownerId == actor.id" },
  },
} as never);

/** A store whose writes wait while `held` is set, so a second request finds the first in progress. */
class HeldStore extends MemoryStore {
  creates = 0;
  held: Promise<void> | undefined;
  override async create<T>(...args: Parameters<MemoryStore["create"]>): Promise<T> {
    this.creates += 1;
    await this.held;
    return super.create<T>(...args);
  }
  override async find<T>(...args: Parameters<MemoryStore["find"]>) {
    if (args[1]?.title === "explode") throw new Error("connect ECONNREFUSED db.internal:5432 as app_owner");
    return super.find<T>(...args);
  }
}

const port = 4140;
const base = `http://localhost:${port}`;
const store = new HeldStore(undefined, declaredStoreRules(kir));
const server = new KerangkaServer(kir, { port, store, quiet: true, maxBodyBytes: 4096 });

interface Who {
  tenant?: string;
  roles?: string;
  id?: string;
  key?: string;
}

const headersOf = ({ tenant, roles, id, key }: Who): Record<string, string> => ({
  "Content-Type": "application/json",
  ...(tenant ? { "X-Tenant-Id": tenant } : {}),
  ...(roles ? { "X-Actor-Roles": roles } : {}),
  ...(id ? { "X-Actor-Id": id } : {}),
  ...(key ? { "Idempotency-Key": key } : {}),
});

const call = (method: string, path: string, who: Who, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: headersOf(who), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const alpha: Who = { tenant: "A", roles: "staff", id: "u-a" };
const beta: Who = { tenant: "B", roles: "staff", id: "u-b" };

beforeAll(() => server.start());
afterAll(() => server.stop());

describe("an Idempotency-Key", () => {
  it("replays the answer to the caller that got it, and to no one else", async () => {
    const body = { id: "i-1", title: "Secret of A" };
    expect((await call("POST", "/api/Leave", { ...alpha, key: "K1" }, body)).status).toBe(201);

    const again = await call("POST", "/api/Leave", { ...alpha, key: "K1" }, body);
    expect(again.status).toBe(201);
    expect(again.headers.get("x-idempotent-replayed")).toBe("true");
    expect(again.headers.get("x-cache-lookup")).toBe("HIT");
    expect(await again.json()).toMatchObject({ id: "i-1", title: "Secret of A" });

    const stranger = await call("POST", "/api/Leave", { tenant: "B", key: "K1" }, body);
    expect(stranger.status).toBe(403);
    expect(await stranger.text()).not.toContain("Secret of A");

    const other = await call("POST", "/api/Leave", { ...beta, key: "K1" }, { id: "i-2", title: "Of B" });
    expect(other.status).toBe(201);
    expect(await other.json()).toMatchObject({ id: "i-2", title: "Of B" });
  });

  it("is refused for another request", async () => {
    expect((await call("POST", "/api/Leave", { ...alpha, key: "K2" }, { id: "i-3", title: "One" })).status).toBe(201);
    const reused = await call("POST", "/api/Leave", { ...alpha, key: "K2" }, { id: "i-4", title: "Two" });
    expect(reused.status).toBe(422);
    expect(await reused.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await store.get("Leave", "i-4")).toBeNull();
  });

  it("runs two requests sent together once", async () => {
    const before = store.creates;
    const send = () => call("POST", "/api/Leave", { ...alpha, key: "K3" }, { title: "Twice" });
    let release = () => {};
    store.held = new Promise((resolve) => (release = resolve));
    const both = [send(), send()];
    try {
      // Whichever arrives second is answered while the first still waits on the store.
      expect((await Promise.race(both)).status).toBe(409);
    } finally {
      release();
      store.held = undefined;
    }
    expect((await Promise.all(both)).map((res) => res.status).sort()).toEqual([201, 409]);
    expect(store.creates).toBe(before + 1);
  });

  it("is free again after a request that was refused", async () => {
    expect((await call("POST", "/api/Leave", { ...alpha, key: "K4" }, { id: "i-5" })).status).toBe(422);
    expect((await call("POST", "/api/Leave", { ...alpha, key: "K4" }, { id: "i-5", title: "Now" })).status).toBe(201);
  });

  it("replays a delete", async () => {
    expect((await call("DELETE", "/api/Leave/i-5", { ...alpha, key: "K5" })).status).toBe(204);
    const again = await call("DELETE", "/api/Leave/i-5", { ...alpha, key: "K5" });
    expect(again.status).toBe(204);
    expect(again.headers.get("x-idempotent-replayed")).toBe("true");
  });
});

describe("the change stream", () => {
  const open = async (path: string, who: Who) => {
    const stop = new AbortController();
    const res = await fetch(`${base}${path}`, { headers: { ...headersOf(who), Accept: "text/event-stream" }, signal: stop.signal });
    const seen: ChangeEvent[] = [];
    const reading = (async () => {
      let text = "";
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream()) as unknown as AsyncIterable<string>) {
        text += chunk;
        const frames = text.split("\n\n");
        text = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split("\n").find((line) => line.startsWith("data:"));
          if (data) seen.push(JSON.parse(data.slice(5)) as ChangeEvent);
        }
      }
    })().catch(() => undefined);
    return {
      res,
      seen,
      close: async () => {
        stop.abort();
        await reading;
      },
    };
  };

  const until = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  };

  it("is refused to a caller that may not read, or names no tenant", async () => {
    for (const who of [{}, { tenant: "A" }, { roles: "staff", id: "u-a" }] as Who[]) {
      const { res, close } = await open("/api/Leave/events", who);
      expect(res.status, JSON.stringify(who)).toBe(403);
      await close();
    }
  });

  it("tells a follower only of records it may read", async () => {
    const mine = await open("/api/Note/events", alpha);
    const theirs = await open("/api/Note/events", { ...alpha, id: "u-a2" });
    try {
      expect(mine.res.status).toBe(200);
      expect((await call("POST", "/api/Note", beta, { id: "n-b", text: "B", ownerId: "u-a" })).status).toBe(201);
      expect((await call("POST", "/api/Note", alpha, { id: "n-2", text: "2", ownerId: "u-a2" })).status).toBe(201);
      expect((await call("POST", "/api/Note", alpha, { id: "n-1", text: "1", ownerId: "u-a" })).status).toBe(201);
      // A record handed to someone else leaves one list and enters another.
      expect((await call("PUT", "/api/Note/n-1", alpha, { ownerId: "u-a2" })).status).toBe(200);
      expect((await call("DELETE", "/api/Note/n-1", alpha)).status).toBe(204);
      await until(() => mine.seen.length >= 2 && theirs.seen.length >= 3);

      expect(mine.seen.map((e) => `${e.operation} ${e.id}`)).toEqual(["create n-1", "update n-1"]);
      expect(theirs.seen.map((e) => `${e.operation} ${e.id}`)).toEqual(["create n-2", "update n-1", "delete n-1"]);
    } finally {
      await mine.close();
      await theirs.close();
    }
  });
});

describe("a request body", () => {
  const send = (chunks: Buffer[], headers: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(`${base}/api/Leave`, { method: "POST", headers: { ...headersOf(alpha), ...headers } }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode!, text: Buffer.concat(parts).toString("utf8") }));
      });
      req.on("error", reject);
      void (async () => {
        for (const chunk of chunks) {
          req.write(chunk);
          await new Promise((next) => setTimeout(next, 15));
        }
        req.end();
      })();
    });

  it("keeps a character split across two chunks", async () => {
    const bytes = Buffer.from(JSON.stringify({ id: "b-1", title: "Cuti Rénée 休暇" }), "utf8");
    const middle = bytes.indexOf(Buffer.from("é")) + 1;
    const { status, text } = await send([bytes.subarray(0, middle), bytes.subarray(middle)]);
    expect(status).toBe(201);
    expect(JSON.parse(text)).toMatchObject({ title: "Cuti Rénée 休暇" });
  });

  it("is refused past the limit, whether or not it says how long it is", async () => {
    const big = Buffer.from(JSON.stringify({ id: "b-2", title: "x".repeat(8000) }));
    const framings: Array<Record<string, string>> = [
      { "Content-Length": String(big.length) },
      { "Transfer-Encoding": "chunked" },
    ];
    for (const headers of framings) {
      const { status, text } = await send([big.subarray(0, 5000), big.subarray(5000)], headers);
      expect(status).toBe(413);
      expect(JSON.parse(text)).toMatchObject({ code: "PAYLOAD_TOO_LARGE", status: 413 });
    }
    expect(await store.get("Leave", "b-2")).toBeNull();
  });
});

describe("an internal fault", () => {
  it("is answered without its message", async () => {
    const res = await call("GET", "/api/Leave?title=explode", alpha);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toMatch(/ECONNREFUSED|app_owner/);
    expect(JSON.parse(text)).toMatchObject({ code: "INTERNAL_ERROR" });
  });
});
