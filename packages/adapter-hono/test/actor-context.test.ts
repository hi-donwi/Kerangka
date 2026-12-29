import { describe, expect, it, vi } from "vitest";
import { compile } from "@kerangka/compiler";
import type { ActorContext as EngineActorContext } from "@kerangka/engine-ts";
import {
  ActorContextError,
  MemoryStore,
  mapActorContextToHostActor,
  type ActorContext,
} from "@kerangka/ports";
import { createKerangkaHonoApp } from "../src/index.js";

const kir = compile(JSON.stringify({
  kerangka: "0.1",
  app: "actor-surface-check",
  multitenancy: { strategy: "discriminator", field: "tenantId" },
  roles: ["staff", "buyer"],
  entities: {
    Order: {
      fields: {
        id: "string!",
        tenantId: "string!",
        portalAppId: "string!",
        portalTenantId: "string!",
        party: "string!",
        title: "string!",
      },
      permissions: {
        read: {
          staff: true,
          buyer: "party == actor.linkedPartyId && portalAppId == actor.portalAppId && portalTenantId == actor.portalTenantId",
        },
        create: ["staff"],
        update: ["staff"],
        delete: ["staff"],
      },
    },
  },
}));

const staffActor: ActorContext = {
  actorKind: "workforce",
  principalId: "staff-1",
  orgId: "org-1",
  workspaceId: "ws-alpha",
  portalTenantId: null,
  portalAppId: null,
  linkedPartyId: null,
  roles: ["staff"],
  unitIds: ["ops"],
  policyVersion: "2026-12-29",
  permissions: ["orders:read"],
};

const buyerActor: ActorContext = {
  actorKind: "portal_user",
  principalId: "buyer-1",
  orgId: "org-1",
  workspaceId: "ws-alpha",
  portalTenantId: "pt-1",
  portalAppId: "trade",
  linkedPartyId: "party-a",
  roles: ["buyer"],
  unitIds: [],
  policyVersion: "2026-12-29",
  permissions: ["orders:read"],
};

async function seededStore(): Promise<MemoryStore> {
  const store = new MemoryStore();
  await store.create("Order", {
    id: "ord-a", tenantId: "ws-alpha", portalAppId: "trade", portalTenantId: "pt-1", party: "party-a", title: "Buyer A",
  });
  await store.create("Order", {
    id: "ord-b", tenantId: "ws-alpha", portalAppId: "trade", portalTenantId: "pt-1", party: "party-b", title: "Buyer B",
  });
  await store.create("Order", {
    id: "ord-other", tenantId: "ws-beta", portalAppId: "trade", portalTenantId: "pt-2", party: "party-a", title: "Other ws",
  });
  return store;
}

describe("adapter-hono shared ActorContext integration", () => {
  it("ignores arbitrary untrusted headers when resolveContext supplies a mapped ActorContext", async () => {
    const store = await seededStore();
    const mapped: EngineActorContext = mapActorContextToHostActor(buyerActor, "portal");
    const app = createKerangkaHonoApp(kir, {
      store,
      trustContextHeaders: true,
      resolveContext: async () => mapped,
    });
    const res = await app.request("/api/order?tenantId=ws-beta", {
      headers: {
        "X-Actor-Id": "forged-staff",
        "X-Actor-Roles": "staff",
        "X-Actor-Kind": "workforce",
        "X-Tenant-Id": "ws-beta",
        "X-Org-Id": "org-other",
        "X-Workspace-Id": "ws-beta",
        "X-Portal-Tenant-Id": "pt-2",
        "X-Portal-App-Id": "other-app",
        "X-Linked-Party-Id": "party-b",
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.map((row: { id: string }) => row.id)).toEqual(["ord-a"]);
  });

  it("maps a portal actor on a workforce surface to 403 RFC 9457 PERMISSION_DENIED without touching the store", async () => {
    const store = await seededStore();
    const find = vi.spyOn(store, "find");
    const app = createKerangkaHonoApp(kir, {
      store,
      resolveContext: async () => mapActorContextToHostActor(buyerActor, "workforce"),
    });
    const res = await app.request("/api/order");
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = await res.json();
    expect(body.code).toBe("PERMISSION_DENIED");
    expect(body.status).toBe(403);
    expect(body.title).toBe("Forbidden");
    expect(body.stack).toBeUndefined();
    expect(body.instance).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
  });

  it("maps missing tenant ActorContextError to 403 RFC 9457 TENANT_REQUIRED without touching the store", async () => {
    const store = await seededStore();
    const find = vi.spyOn(store, "find");
    const app = createKerangkaHonoApp(kir, {
      store,
      resolveContext: async () => {
        throw new ActorContextError("TENANT_REQUIRED", "internal detail secret-token", "workspaceId");
      },
    });
    const res = await app.request("/api/order");
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = await res.json();
    expect(body.code).toBe("TENANT_REQUIRED");
    expect(body.status).toBe(403);
    expect(body.title).toBe("Forbidden");
    expect(JSON.stringify(body)).not.toContain("secret-token");
    expect(body.stack).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
  });

  it("maps invalid actorKind ActorContextError to 422 RFC 9457 VALIDATION_FAILED without touching the store", async () => {
    const store = await seededStore();
    const find = vi.spyOn(store, "find");
    const app = createKerangkaHonoApp(kir, {
      store,
      resolveContext: async () => {
        throw new ActorContextError("VALIDATION_FAILED", "internal field info", "actorKind");
      },
    });
    const res = await app.request("/api/order");
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = await res.json();
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.status).toBe(422);
    expect(body.title).toBe("Validation Failed");
    expect(JSON.stringify(body)).not.toContain("internal field info");
    expect(body.stack).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
  });

  it("keeps non-ActorContextError failures as 500 INTERNAL_ERROR without leaking details", async () => {
    const store = await seededStore();
    const find = vi.spyOn(store, "find");
    const app = createKerangkaHonoApp(kir, {
      store,
      resolveContext: async () => {
        throw new Error("database connection password=leak");
      },
    });
    const res = await app.request("/api/order");
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = await res.json();
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(body)).not.toContain("password=leak");
    expect(body.stack).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
  });

  it("isolates workforce queries to workspaceId via mapped HostActor", async () => {
    const store = await seededStore();
    const app = createKerangkaHonoApp(kir, {
      store,
      resolveContext: async () => mapActorContextToHostActor(staffActor, "workforce"),
    });
    const res = await app.request("/api/order");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.map((row: { id: string }) => row.id).sort()).toEqual(["ord-a", "ord-b"]);
  });
});
