/**
 * The answer to a change holds what its caller may read, on both TypeScript servers (ADR-0073).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "tips",
  roles: ["public", "handler", "lead"],
  entities: {
    Tip: {
      key: "number",
      fields: { number: "string!", handlerId: "string", text: "string", reward: "decimal(12,2)", state: "enum(new,open,closed) = new" },
      permissions: {
        create: ["public", "lead"],
        read: { lead: true, handler: "handlerId == actor.id" },
        update: ["handler", "lead"],
      },
      actions: {
        note: {
          roles: ["handler"],
          input: { text: "string!" },
          do: [{ set: { text: "input.text" } }],
          emit: [{ event: "TipNoted", data: { reward: "reward" } }],
        },
      },
      workflow: {
        field: "state",
        initial: "new",
        transitions: { open: { from: "new", to: "open", roles: ["handler", "public"] } },
      },
    },
  },
} as never);

type Answer = { status: number; body: any; replayed: boolean };
type Ask = (method: string, path: string, actor: [id: string, role: string], body?: unknown, key?: string) => Promise<Answer>;

const ann: [string, string] = ["ann", "handler"];
const bob: [string, string] = ["bob", "handler"];
const lead: [string, string] = ["eve", "lead"];
const visitor: [string, string] = ["", "public"];
const tip = (number: string) => ({ number, handlerId: "ann", text: "By the pier", reward: "250.00" });

describe.each(["node", "hono"])("the %s host", (host) => {
  let ask: Ask;
  let server: KerangkaServer | undefined;

  beforeAll(async () => {
    const request = async (path: string, init: RequestInit) => {
      if (server) return fetch(`http://localhost:${server.port}${path}`, init);
      return app!.request(path, init);
    };
    const app = host === "hono" ? createKerangkaHonoApp(kir, { trustContextHeaders: true }) : undefined;
    if (host === "node") {
      server = new KerangkaServer(kir, { port: 0, quiet: true });
      await server.start();
    }
    ask = async (method, path, [id, role], body, key) => {
      const headers = {
        "Content-Type": "application/json",
        "X-Actor-Id": id,
        "X-Actor-Roles": role,
        ...(key ? { "Idempotency-Key": key } : {}),
      };
      const response = await request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return {
        status: response.status,
        body: await response.json(),
        replayed: response.headers.get("X-Idempotent-Replayed") === "true",
      };
    };
  });

  afterAll(() => server?.stop());

  it("answers a create with the key alone, and again for the same Idempotency-Key", async () => {
    const created = await ask("POST", "/api/Tip", visitor, tip("t1"), "once");
    expect(created).toMatchObject({ status: 201, body: { number: "t1" } });
    expect(Object.keys(created.body)).toEqual(["number"]);
    const again = await ask("POST", "/api/Tip", visitor, tip("t1"), "once");
    expect(again).toEqual({ ...created, replayed: true });
  });

  it("answers whoever may read the record with all of it", async () => {
    expect((await ask("POST", "/api/Tip", lead, tip("t2"))).body).toMatchObject({ number: "t2", text: "By the pier", reward: "250.00" });
    expect((await ask("PATCH", "/api/Tip/t2", ann, { text: "By the bridge" })).body).toMatchObject({ text: "By the bridge", reward: "250.00" });
  });

  it("answers an update by the same condition that a GET is decided by", async () => {
    await ask("POST", "/api/Tip", lead, tip("t3"));
    expect((await ask("GET", "/api/Tip/t3", bob)).status).toBe(403);
    for (const method of ["PUT", "PATCH"]) {
      expect(await ask(method, "/api/Tip/t3", bob, { text: "By the dam" })).toMatchObject({ status: 200, body: { number: "t3" } });
      expect(Object.keys((await ask(method, "/api/Tip/t3", bob, { text: "By the dam" })).body)).toEqual(["number"]);
    }
    // It is decided on the record as it now is: ann hands it over, and cannot read it anymore.
    const handed = await ask("PATCH", "/api/Tip/t3", ann, { handlerId: "bob" });
    expect(handed).toMatchObject({ status: 200, body: { number: "t3" } });
    expect(Object.keys(handed.body)).toEqual(["number"]);
    expect((await ask("GET", "/api/Tip/t3", bob)).body).toMatchObject({ text: "By the dam", handlerId: "bob" });
  });

  it("answers an action and a transition without the record, or what its events carry", async () => {
    await ask("POST", "/api/Tip", lead, tip("t4"));
    const kept = await ask("POST", "/api/Tip/t4/actions/note", bob, { text: "Seen" });
    expect(kept.status).toBe(200);
    expect(kept.body.record).toEqual({ number: "t4" });
    expect(kept.body.events).toHaveLength(1);
    expect(kept.body.events[0].type).toBe("TipNoted");
    expect(JSON.stringify(kept.body)).not.toContain("250");

    const told = await ask("POST", "/api/Tip/t4/actions/note", ann, { text: "Seen" });
    expect(told.body.record).toMatchObject({ text: "Seen", reward: "250.00" });
    expect(Number(told.body.events[0].data.reward)).toBe(250);

    const route = host === "node" ? "actions" : "transitions";
    expect(await ask("POST", `/api/Tip/t4/${route}/open`, visitor, {})).toMatchObject({ status: 200, body: { record: { number: "t4" } } });
  });

  it("answers an MCP tool the same way", async () => {
    const call = async (actor: [string, string], name: string, args: unknown): Promise<string> =>
      (await ask("POST", "/api/mcp/call", actor, { name, arguments: args })).body.content[0].text;
    const created = await call(visitor, "create_tip", { ...tip("t5") });
    expect(created).toContain("Created Tip");
    expect(created).not.toContain("By the pier");
    const id = /ID '([^']+)'/.exec(created)![1]!;
    expect(await call(lead, "get_tip", { id })).toContain("By the pier");
    expect(await call(bob, "update_tip", { id, patch: { text: "By the dam" } })).not.toContain("By the dam");
    expect(await call(ann, "update_tip", { id, patch: { text: "By the lock" } })).toContain("By the lock");
    const noted = await call(bob, "action_tip_note", { id, text: "Seen" });
    expect(noted).toContain("executed successfully");
    expect(noted).not.toContain("250");
  });
});
