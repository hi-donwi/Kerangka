import { describe, expect, it } from "vitest";
import {
  ACTOR_KINDS,
  ActorContextError,
  assertActorSurface,
  mapActorContextToHostActor,
  validateActorContext,
  type ActorContext,
  type ActorSurface,
} from "../src/index.js";

function validWorkforceActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorKind: "workforce",
    principalId: "user-1",
    orgId: "org-1",
    workspaceId: "ws-1",
    portalTenantId: null,
    portalAppId: null,
    linkedPartyId: null,
    roles: ["staff"],
    unitIds: ["unit-a"],
    policyVersion: "2026-12-29",
    permissions: ["orders:read"],
    ...overrides,
  };
}

function validPortalActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorKind: "portal_user",
    principalId: "portal-user-1",
    orgId: "org-1",
    workspaceId: "ws-1",
    portalTenantId: "pt-1",
    portalAppId: "portal-1",
    linkedPartyId: "party-1",
    roles: ["buyer"],
    unitIds: [],
    policyVersion: "2026-12-29",
    permissions: ["orders:read"],
    ...overrides,
  };
}

function expectActorError(fn: () => unknown, code: ActorContextError["code"], field?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ActorContextError);
  const error = caught as ActorContextError;
  expect(error.code).toBe(code);
  if (field !== undefined) expect(error.field).toBe(field);
}

describe("shared ActorContext contract (M1-K05)", () => {
  it.each(ACTOR_KINDS)("accepts valid actorKind %s", (actorKind) => {
    const actor = validateActorContext(validWorkforceActor({ actorKind }));
    expect(actor.actorKind).toBe(actorKind);
    expect(Object.isFrozen(actor)).toBe(true);
    expect(Object.isFrozen(actor.roles)).toBe(true);
  });

  it("trims string fields and preserves nullable portal scope fields", () => {
    const actor = validateActorContext(
      validPortalActor({
        principalId: " portal-user-1 ",
        orgId: " org-1 ",
        workspaceId: " ws-1 ",
        portalTenantId: " pt-1 ",
        portalAppId: " app-1 ",
        linkedPartyId: " party-1 ",
        roles: [" buyer "],
        unitIds: [" unit-1 "],
        policyVersion: " v1 ",
        permissions: [" orders:read "],
      })
    );
    expect(actor).toEqual({
      actorKind: "portal_user",
      principalId: "portal-user-1",
      orgId: "org-1",
      workspaceId: "ws-1",
      portalTenantId: "pt-1",
      portalAppId: "app-1",
      linkedPartyId: "party-1",
      roles: ["buyer"],
      unitIds: ["unit-1"],
      policyVersion: "v1",
      permissions: ["orders:read"],
    });
  });

  it.each([null, undefined, "actor", 42, []])("rejects non-object input %p fail-closed", (input) => {
    expectActorError(() => validateActorContext(input), "TENANT_REQUIRED");
  });

  it.each([
    ["actorKind", undefined, "VALIDATION_FAILED"],
    ["actorKind", "", "VALIDATION_FAILED"],
    ["actorKind", "admin", "VALIDATION_FAILED"],
    ["principalId", undefined, "PERMISSION_DENIED"],
    ["principalId", "   ", "PERMISSION_DENIED"],
    ["orgId", undefined, "TENANT_REQUIRED"],
    ["orgId", "", "TENANT_REQUIRED"],
    ["workspaceId", undefined, "TENANT_REQUIRED"],
    ["workspaceId", "  ", "TENANT_REQUIRED"],
    ["policyVersion", undefined, "VALIDATION_FAILED"],
    ["policyVersion", "", "VALIDATION_FAILED"],
    ["portalTenantId", undefined, "VALIDATION_FAILED"],
    ["portalTenantId", "", "VALIDATION_FAILED"],
    ["portalAppId", undefined, "VALIDATION_FAILED"],
    ["portalAppId", " ", "VALIDATION_FAILED"],
    ["linkedPartyId", undefined, "VALIDATION_FAILED"],
    ["linkedPartyId", "", "VALIDATION_FAILED"],
    ["roles", "staff", "VALIDATION_FAILED"],
    ["roles", [""], "VALIDATION_FAILED"],
    ["unitIds", null, "VALIDATION_FAILED"],
    ["unitIds", [123], "VALIDATION_FAILED"],
    ["permissions", undefined, "VALIDATION_FAILED"],
    ["permissions", ["ok", "  "], "VALIDATION_FAILED"],
  ] as const)("rejects invalid %s (%p) with %s", (field, value, code) => {
    const candidate: Record<string, unknown> = { ...validWorkforceActor(), [field]: value };
    expectActorError(() => validateActorContext(candidate), code, field);
  });

  it("enforces workforce and portal surface boundaries fail-closed", () => {
    for (const kind of ["workforce", "service", "agent"] as const) {
      expect(assertActorSurface(validWorkforceActor({ actorKind: kind }), "workforce").actorKind).toBe(kind);
      expectActorError(
        () => assertActorSurface(validWorkforceActor({ actorKind: kind }), "portal"),
        "PERMISSION_DENIED",
        "actorKind"
      );
    }
    for (const kind of ["portal_user", "anonymous"] as const) {
      expect(assertActorSurface(validPortalActor({ actorKind: kind }), "portal").actorKind).toBe(kind);
      expectActorError(
        () => assertActorSurface(validPortalActor({ actorKind: kind }), "workforce"),
        "PERMISSION_DENIED",
        "actorKind"
      );
    }
    expectActorError(
      () => assertActorSurface(validWorkforceActor(), "unknown" as ActorSurface),
      "PERMISSION_DENIED",
      "surface"
    );
  });

  it("maps ActorContext to HostActor with workspaceId as tenantId and cloned arrays", () => {
    const source = validPortalActor();
    const mapped = mapActorContextToHostActor(source, "portal");
    expect(mapped.id).toBe(source.principalId);
    expect(mapped.tenantId).toBe(source.workspaceId);
    expect(mapped.portalTenantId).toBe("pt-1");
    expect(mapped.portalAppId).toBe("portal-1");
    expect(mapped.linkedPartyId).toBe("party-1");
    expect(mapped.orgId).toBe("org-1");
    expect(mapped.workspaceId).toBe("ws-1");
    expect(mapped.policyVersion).toBe("2026-12-29");
    mapped.roles.push("tampered");
    mapped.unitIds.push("tampered");
    mapped.permissions.push("tampered");
    expect(source.roles).toEqual(["buyer"]);
    expect(source.unitIds).toEqual([]);
    expect(source.permissions).toEqual(["orders:read"]);
  });

  it("rejects cross-surface actors inside mapActorContextToHostActor", () => {
    expectActorError(() => mapActorContextToHostActor(validPortalActor(), "workforce"), "PERMISSION_DENIED", "actorKind");
    expectActorError(() => mapActorContextToHostActor(validWorkforceActor(), "portal"), "PERMISSION_DENIED", "actorKind");
  });
});
