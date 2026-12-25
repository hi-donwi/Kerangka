/**
 * The HTTP path honours role-map permissions (PLAN.md §5.1). Before this, `canOperate` read a
 * role map as "not a list" and allowed every caller: a viewer could PUT an invoice that the
 * model said only admin and billing (on drafts) may change.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { createKerangkaHonoApp } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "perms",
  roles: ["admin", "billing", "viewer"],
  entities: {
    Invoice: {
      fields: { number: "string!", status: "enum(draft, sent) = draft" },
      permissions: {
        read: ["admin", "billing", "viewer"],
        create: ["admin", "billing"],
        update: { admin: true, billing: "status == 'draft'" },
        delete: [],
      },
    },
    Note: {
      fields: { text: "string!", ownerId: "string!" },
      permissions: { read: { admin: true, viewer: "ownerId == actor.id" } },
    },
    Draft: { fields: { text: "string!" }, permissions: { read: { admin: true, viewer: "len(text) > 3" } } },
  },
} as never);

async function setup() {
  const app = createKerangkaHonoApp(kir, { store: new MemoryStore(), trustContextHeaders: true });
  const as = (roles: string, id = "u-1") => ({ "Content-Type": "application/json", "X-Actor-Roles": roles, "X-Actor-Id": id });
  for (const [id, status] of [["inv-draft", "draft"], ["inv-sent", "sent"]]) {
    const res = await app.request("/api/invoice", { method: "POST", headers: as("admin"), body: JSON.stringify({ id, number: id, status }) });
    expect(res.status).toBe(201);
  }
  for (const [id, ownerId] of [["n-1", "u-1"], ["n-2", "u-2"]]) {
    await app.request("/api/note", { method: "POST", headers: as("admin"), body: JSON.stringify({ id, text: "x", ownerId }) });
  }
  return { app, as };
}

describe("role-map permissions on the HTTP path", () => {
  it("refuses an update to a role the map does not grant", async () => {
    const { app, as } = await setup();
    const res = await app.request("/api/invoice/inv-draft", { method: "PUT", headers: as("viewer"), body: JSON.stringify({ number: "X" }) });
    expect(res.status).toBe(403);
  });

  it("decides a conditional update against the stored record", async () => {
    const { app, as } = await setup();
    const draft = await app.request("/api/invoice/inv-draft", { method: "PUT", headers: as("billing"), body: JSON.stringify({ number: "D-2" }) });
    expect(draft.status).toBe(200);
    const sent = await app.request("/api/invoice/inv-sent", { method: "PUT", headers: as("billing"), body: JSON.stringify({ number: "S-2" }) });
    expect(sent.status).toBe(403);
  });

  it("refuses a delete granted to no role, even to admin", async () => {
    const { app, as } = await setup();
    const res = await app.request("/api/invoice/inv-draft", { method: "DELETE", headers: as("admin") });
    expect(res.status).toBe(403);
  });

  it("decides a conditional read of one record against it", async () => {
    const { app, as } = await setup();
    expect((await app.request("/api/note/n-1", { headers: as("viewer", "u-1") })).status).toBe(200);
    expect((await app.request("/api/note/n-1", { headers: as("viewer", "u-2") })).status).toBe(403);
  });

  it("lists the records that the condition of a role allows", async () => {
    const { app, as } = await setup();
    const listed = async (roles: string, id?: string) => {
      const res = await app.request("/api/note", { headers: as(roles, id) });
      const body = (await res.json()) as { items?: { id: string }[]; total?: number };
      return [res.status, body.items?.map((item) => item.id), body.total];
    };
    expect(await listed("viewer", "u-1")).toEqual([200, ["n-1"], 1]);
    expect(await listed("viewer", "u-3")).toEqual([200, [], 0]);
    expect(await listed("viewer,admin", "u-1")).toEqual([200, ["n-1", "n-2"], 2]);
    expect((await listed("billing"))[0]).toBe(403);
  });

  it("refuses to list under a condition that a list cannot evaluate", async () => {
    const { app, as } = await setup();
    const res = await app.request("/api/draft", { headers: as("viewer", "u-1") });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "PERMISSION_NEEDS_RECORD", detail: expect.stringContaining("kerangka verify") });
    expect((await app.request("/api/draft", { headers: as("admin") })).status).toBe(200);
  });
});
