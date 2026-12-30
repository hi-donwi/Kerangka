/**
 * Focused tests for FileRef validation and fail-closed quarantine gate (M2-K06).
 * Acceptance: U11/U40/U63.
 */

import { describe, expect, it } from "vitest";
import {
  ActorContextError,
  FILE_QUARANTINE_STATUSES,
  assertFileRefAccessible,
  validateFileRef,
  validateFileRefList,
  type ActorContext,
  type FileRef,
} from "../src/index.js";

const VALID_SHA = "A".repeat(64);

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorKind: "workforce",
    principalId: "staff-1",
    orgId: "org-alpha",
    workspaceId: "ws-1",
    portalTenantId: null,
    portalAppId: null,
    linkedPartyId: null,
    roles: ["reviewer"],
    unitIds: [],
    policyVersion: "2026-12-30",
    permissions: ["files:read"],
    ...overrides,
  };
}

function makeRef(overrides: Partial<FileRef> = {}): FileRef {
  return {
    id: "file-1",
    orgId: "org-alpha",
    workspaceId: "ws-1",
    objectKey: "org-alpha/ws-1/uploads/doc.pdf",
    filename: "doc.pdf",
    contentType: "application/pdf; charset=binary",
    sizeBytes: 1024,
    sha256: VALID_SHA,
    quarantineStatus: "clean",
    visibility: "private",
    uploadedAt: "2026-12-30T00:00:00.000Z",
    scannedAt: "2026-12-30T00:01:00.000Z",
    createdBy: "user-1",
    ...overrides,
  };
}

describe("FileRef contract & quarantine gate (M2-K06)", () => {
  it("normalizes a valid FileRef and exposes the four quarantine statuses", () => {
    expect(FILE_QUARANTINE_STATUSES).toEqual(["pending_scan", "quarantined", "clean", "rejected"]);
    const validated = validateFileRef(makeRef());
    expect(validated.sha256).toBe("a".repeat(64));
    expect(validated.contentType).toBe("application/pdf");
    expect(Object.isFrozen(validated)).toBe(true);
  });

  it("rejects path traversal and unsafe objectKey values", () => {
    const badKeys = [
      "/leading/slash.pdf",
      "../escape.pdf",
      "a/../b.pdf",
      "a/./b.pdf",
      "a//b.pdf",
      "a\\b.pdf",
      "a/%2e%2e/b.pdf",
      "a/%2f/b.pdf",
      "a/b\u0000.pdf",
    ];
    for (const objectKey of badKeys) {
      expect(() => validateFileRef(makeRef({ objectKey }))).toThrow(ActorContextError);
    }
  });

  it("rejects empty tenant scope, bad sha256, negative/float size, and control chars in filename", () => {
    expect(() => validateFileRef(makeRef({ orgId: "" }))).toThrowError(expect.objectContaining({ code: "TENANT_REQUIRED" }));
    expect(() => validateFileRef(makeRef({ workspaceId: "ws/1" }))).toThrowError(expect.objectContaining({ code: "TENANT_REQUIRED" }));
    expect(() => validateFileRef(makeRef({ sha256: "xyz" }))).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => validateFileRef(makeRef({ sizeBytes: -1 }))).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => validateFileRef(makeRef({ sizeBytes: 1.5 }))).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => validateFileRef(makeRef({ filename: "evil\nname.pdf" }))).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => validateFileRef(makeRef({ filename: "../evil.pdf" }))).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => validateFileRef(makeRef({ contentType: "not-a-mime" }))).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => validateFileRef(makeRef({ uploadedAt: "not-a-date" }))).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
  });

  it("validates list<file> limits, content types, uniqueness, and tenant uniformity", () => {
    const a = makeRef({ id: "f1", sizeBytes: 500, contentType: "image/png" });
    const b = makeRef({ id: "f2", sizeBytes: 700, contentType: "application/pdf" });

    const list = validateFileRefList([a, b], {
      maxItems: 2,
      maxTotalBytes: 1200,
      allowedContentTypes: ["image/png", "application/pdf; charset=utf-8"],
    });
    expect(list).toHaveLength(2);

    expect(() => validateFileRefList([a, b], { maxItems: 1 })).toThrow(ActorContextError);
    expect(() => validateFileRefList([a, b], { maxTotalBytes: 1199 })).toThrow(ActorContextError);
    expect(() => validateFileRefList([a, b], { allowedContentTypes: ["image/png"] })).toThrow(ActorContextError);
    expect(() => validateFileRefList([a, makeRef({ id: "f1" })])).toThrow(ActorContextError);
    expect(() => validateFileRefList([a, makeRef({ id: "f3", orgId: "org-beta" })])).toThrowError(
      expect.objectContaining({ code: "TENANT_REQUIRED" })
    );
  });

  it("blocks pending_scan, quarantined, and rejected files on every surface (fail-closed)", () => {
    const staff = makeActor();
    const portalUser = makeActor({ actorKind: "portal_user", portalAppId: "app-1" });
    const anon = makeActor({ actorKind: "anonymous", principalId: "anon", portalAppId: "app-1" });

    for (const status of ["pending_scan", "quarantined", "rejected"] as const) {
      const ref = makeRef({ quarantineStatus: status, visibility: "public" });
      expect(() => assertFileRefAccessible(ref, staff, { surface: "workforce" })).toThrowError(
        expect.objectContaining({ code: "PERMISSION_DENIED" })
      );
      expect(() => assertFileRefAccessible(ref, portalUser, { surface: "portal" })).toThrowError(
        expect.objectContaining({ code: "PERMISSION_DENIED" })
      );
      expect(() => assertFileRefAccessible(ref, anon, { surface: "public" })).toThrowError(
        expect.objectContaining({ code: "PERMISSION_DENIED" })
      );
    }
  });

  it("enforces visibility, tenant match, and surface boundary on clean files", () => {
    const cleanPublic = makeRef({ quarantineStatus: "clean", visibility: "public" });
    const cleanPrivate = makeRef({ quarantineStatus: "clean", visibility: "private" });
    const staff = makeActor();
    const portalUser = makeActor({ actorKind: "portal_user", portalAppId: "app-1" });
    const anon = makeActor({ actorKind: "anonymous", principalId: "anon", portalAppId: "app-1" });
    const otherTenantStaff = makeActor({ orgId: "org-beta" });

    expect(assertFileRefAccessible(cleanPublic, anon, { surface: "public" }).id).toBe("file-1");
    expect(assertFileRefAccessible(cleanPublic, portalUser, { surface: "portal" }).id).toBe("file-1");
    expect(assertFileRefAccessible(cleanPrivate, staff, { surface: "workforce" }).id).toBe("file-1");
    expect(assertFileRefAccessible(cleanPrivate, portalUser, { surface: "portal" }).id).toBe("file-1");

    expect(() => assertFileRefAccessible(cleanPrivate, anon, { surface: "public" })).toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" })
    );
    expect(() => assertFileRefAccessible(cleanPrivate, portalUser, { surface: "public" })).toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" })
    );
    expect(() => assertFileRefAccessible(cleanPublic, otherTenantStaff, { surface: "workforce" })).toThrowError(
      expect.objectContaining({ code: "TENANT_REQUIRED" })
    );
    expect(() => assertFileRefAccessible(cleanPublic, staff, { surface: "public" })).toThrowError(
      expect.objectContaining({ code: "PERMISSION_DENIED" })
    );
    const guestActor = { ...anon, actorKind: "guest" } as unknown as ActorContext;
    expect(() => assertFileRefAccessible(cleanPublic, guestActor, { surface: "public" })).toThrowError(
      expect.objectContaining({ code: "VALIDATION_FAILED" })
    );
  });
});
