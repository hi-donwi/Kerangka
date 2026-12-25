import { afterEach, describe, expect, it } from "vitest";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { compile } from "@kerangka/compiler";
import { MemoryStore, type StorePort } from "@kerangka/ports";
import { KerangkaServer } from "../src/server.js";

/**
 * An action called `create`, `update` or `delete` is that operation (ADR-0064), so it asks for its
 * roles and for `permissions`. Run by its name, it asked for its roles only.
 */
const kir = compile({
  kerangka: "0.1",
  app: "notes",
  roles: ["manager", "clerk", "system"],
  entities: {
    Note: {
      fields: { id: "string!", ownerId: "string!", body: "string" },
      permissions: {
        read: ["manager", "clerk"],
        create: ["manager"],
        update: { manager: true, clerk: "ownerId == actor.id" },
        delete: ["manager"],
      },
      actions: {
        create: { roles: ["manager", "clerk"], run: { body: "'made'" } },
        update: { roles: ["manager", "clerk", "system"], run: { body: "'changed'" } },
        delete: { roles: ["manager", "clerk"] },
      },
    },
  },
} as never);

type Way = (operation: string, id: string, role: string) => Promise<{ ok: boolean; status: number; said: string }>;

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const node = async (store: StorePort) => {
  const server = new KerangkaServer(kir, { port: 0, store, quiet: true });
  await server.start();
  stops.push(() => server.stop());
  return server;
};
const headersOf = (role: string) => ({ "content-type": "application/json", "x-actor-id": "ana", "x-actor-roles": role });
type Request = (path: string, init: RequestInit) => Response | Promise<Response>;
const byRoute = (request: Request): Way => async (operation, id, role) => {
  const answer = await request(`/api/note/${id}/actions/${operation}`, { method: "POST", headers: headersOf(role), body: "{}" });
  return { ok: answer.ok, status: answer.status, said: await answer.text() };
};
const byTool = (request: Request): Way => async (operation, id, role) => {
  const body = JSON.stringify({ name: `action_note_${operation}`, arguments: { id } });
  const answer = await request("/api/mcp/call", { method: "POST", headers: headersOf(role), body });
  const said = await answer.text();
  return { ok: answer.ok && !(JSON.parse(said) as { isError?: boolean }).isError, status: answer.status, said };
};
const hono = (store: StorePort): Request => {
  const app = createKerangkaHonoApp(kir, { store, trustContextHeaders: true });
  return (path, init) => app.request(path, init);
};
const overNode = async (store: StorePort): Promise<Request> => {
  const { port } = await node(store);
  return (path, init) => fetch(`http://localhost:${port}${path}`, init);
};

const ways: Record<string, (store: StorePort) => Promise<Way>> = {
  "a route of KerangkaServer": async (store) => byRoute(await overNode(store)),
  "a tool of KerangkaServer": async (store) => byTool(await overNode(store)),
  "a route of the Hono adapter": async (store) => byRoute(hono(store)),
  "a tool of the Hono adapter": async (store) => byTool(hono(store)),
};

const notes = async () => {
  const store = new MemoryStore();
  await store.create("Note", { id: "mine", ownerId: "ana", body: "as stored" });
  await store.create("Note", { id: "theirs", ownerId: "budi", body: "as stored" });
  const bodies = async () => (await store.find<{ id: string; body: string }>("Note")).items.map(({ id, body }) => `${id}: ${body}`).sort();
  return { store, bodies };
};
const untouched = ["mine: as stored", "theirs: as stored"];

describe.each(Object.keys(ways))("an action with the name of an operation, asked for by %s", (way) => {
  const open = async () => {
    const { store, bodies } = await notes();
    return { bodies, ask: await ways[way]!(store) };
  };
  const refused = async (ask: Way, operation: string, id: string, role: string) => {
    const answer = await ask(operation, id, role);
    expect(answer.ok).toBe(false);
    expect(answer.said).toMatch(/PERMISSION_DENIED|requires one of/);
    if (way.startsWith("a route")) expect(answer.status).toBe(403);
  };

  it("holds `permissions.update`, and its condition on the record as stored", async () => {
    const { ask, bodies } = await open();
    await refused(ask, "update", "theirs", "clerk");
    await refused(ask, "update", "mine", "system");
    expect(await bodies()).toEqual(untouched);
    expect(await ask("update", "mine", "clerk")).toMatchObject({ ok: true });
    expect(await ask("update", "theirs", "manager")).toMatchObject({ ok: true });
    expect(await bodies()).toEqual(["mine: changed", "theirs: changed"]);
  });

  it("holds `permissions.delete`", async () => {
    const { ask, bodies } = await open();
    await refused(ask, "delete", "mine", "clerk");
    expect(await bodies()).toEqual(untouched);
    expect(await ask("delete", "mine", "manager")).toMatchObject({ ok: true });
    expect(await bodies()).toEqual(["theirs: as stored"]);
  });

  it("holds `permissions.create`", async () => {
    const { ask, bodies } = await open();
    await refused(ask, "create", "mine", "clerk");
    expect(await bodies()).toEqual(untouched);
    expect(await ask("create", "mine", "manager")).toMatchObject({ ok: true });
    expect(await bodies()).toEqual(["mine: made", "theirs: as stored"]);
  });
});

describe("a job that runs an action with the name of an operation", () => {
  it("is held to `permissions` as the roles it has", async () => {
    const { store, bodies } = await notes();
    const server = await node(store);
    await server.executeScheduledJob({ id: "j-1", name: "rewrite", payload: {}, action: "Note.update", target: "mine" });
    // The job is `system`, which `permissions.update` does not name.
    expect(await bodies()).toEqual(untouched);
  });
});
