/**
 * The Hono host hands the actor's roles to the screen projector, which filters navigation and
 * names the landing route (ADR-0052). The projector here is a fake that records what it was
 * given, so these tests pin the host's part only.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { createKerangkaHonoApp, type ScreensProjectorLike, type ScreenViewer } from "../src/index.js";

const kir = compile(JSON.stringify({
  kerangka: "0.1",
  app: "leave",
  roles: ["employee", "manager"],
  entities: { Request: { fields: { reason: "string" } } },
  views: { requests: { list: "Request" }, request: { form: "Request" } },
}));

function recording() {
  const seen: Array<{ call: string; roles: readonly string[] | undefined }> = [];
  const screens: ScreensProjectorLike = {
    views: () => [{ id: "requests", kind: "list", entity: "Request", route: "/requests" }],
    view: (id) => id === "requests"
      ? { id, kind: "list", entity: "Request", route: "/requests" }
      : { id, kind: "form", entity: "Request", route: "/request/:id" },
    list: (id, viewer) => {
      seen.push({ call: `list:${id}`, roles: viewer?.roles });
      return {};
    },
    form: (id, _record, viewer) => {
      seen.push({ call: `form:${id}`, roles: viewer?.roles });
      return {};
    },
    kpis: () => [],
    dashboard: () => ({}),
    landing: (viewer: ScreenViewer) => {
      seen.push({ call: "landing", roles: viewer.roles });
      return viewer.roles.includes("manager") ? { view: "requests", route: "/requests" } : undefined;
    },
  };
  return { screens, seen };
}

const as = (roles: string) => ({ headers: { "X-Actor-Id": "u-1", "X-Actor-Roles": roles } });

describe("screens navigation on the Hono host (ADR-0052)", () => {
  it("names the actor's landing route, or null when it sees no entry", async () => {
    const { screens, seen } = recording();
    const app = createKerangkaHonoApp(kir, { store: new MemoryStore(), screens, trustContextHeaders: true });
    expect((await (await app.request("/screens", as("manager"))).json()).landing).toEqual({ view: "requests", route: "/requests" });
    expect((await (await app.request("/screens", as("employee"))).json()).landing).toBeNull();
    expect((await (await app.request("/screens")).json()).landing).toBeNull();
    expect(seen).toEqual([
      { call: "landing", roles: ["manager"] },
      { call: "landing", roles: ["employee"] },
      { call: "landing", roles: [] },
    ]);
  });

  it("answers null when the projector predates landing routes", async () => {
    const { screens } = recording();
    const { landing: _landing, ...older } = screens;
    const app = createKerangkaHonoApp(kir, { store: new MemoryStore(), screens: older, trustContextHeaders: true });
    expect((await (await app.request("/screens", as("manager"))).json())).toEqual({
      screens: [{ id: "requests", kind: "list", entity: "Request", route: "/requests" }],
      landing: null,
    });
  });

  it("projects list and form screens for the actor's roles", async () => {
    const { screens, seen } = recording();
    const app = createKerangkaHonoApp(kir, { store: new MemoryStore(), screens, trustContextHeaders: true });
    expect((await app.request("/screens/requests", as("employee"))).status).toBe(200);
    expect((await app.request("/screens/request", as("employee,manager"))).status).toBe(200);
    expect(seen).toEqual([
      { call: "list:requests", roles: ["employee"] },
      { call: "form:request", roles: ["employee", "manager"] },
    ]);
  });
});
