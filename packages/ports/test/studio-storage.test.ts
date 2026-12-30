/**
 * Focused tests for StudioStoragePort and MemoryStudioStorage (M1-K11a, Contract 4).
 * Acceptance: U03/U06/U54 (CAS revision conflict, tenant isolation, workforce surface, layout roundtrip).
 */

import { describe, expect, it } from "vitest";
import {
  ActorContextError,
  MemoryStudioStorage,
  STUDIO_READ_PERMISSION,
  STUDIO_WRITE_PERMISSION,
  type ActorContext,
  type StudioProjectScope,
} from "../src/index.js";

const scopeA: StudioProjectScope = { orgId: "org-1", workspaceId: "ws-1", projectId: "proj-a" };
const scopeB: StudioProjectScope = { orgId: "org-2", workspaceId: "ws-2", projectId: "proj-a" };

const staff = (overrides: Partial<ActorContext> = {}): ActorContext => ({
  actorKind: "workforce",
  principalId: "editor-1",
  orgId: "org-1",
  workspaceId: "ws-1",
  portalTenantId: null,
  portalAppId: null,
  linkedPartyId: null,
  roles: ["builder"],
  unitIds: [],
  policyVersion: "1",
  permissions: [STUDIO_READ_PERMISSION, STUDIO_WRITE_PERMISSION],
  ...overrides,
});

describe("MemoryStudioStorage (StudioStoragePort)", () => {
  it("supports draft read/write and revision CAS rejecting stale editors with VERSION_CONFLICT", async () => {
    const storage = new MemoryStudioStorage();
    const editorA = staff({ principalId: "editor-a" });
    const editorB = staff({ principalId: "editor-b" });

    const draft = await storage.saveDraft({
      actor: editorA,
      scope: scopeA,
      draftId: "draft-1",
      baseRevision: null,
      sources: { "model.json": { format: "json", text: "{\"app\":\"demo\"}" } },
    });
    expect(draft.updatedBy).toBe("editor-a");
    expect((await storage.readDraft({ actor: editorB, scope: scopeA, draftId: "draft-1" }))?.sources["model.json"]?.text).toBe("{\"app\":\"demo\"}");

    const rev1 = await storage.saveRevision({
      actor: editorA,
      scope: scopeA,
      expectedRevision: null,
      newRevision: "sha256:rev1",
      sources: { "model.json": { format: "json", text: "{\"v\":1}" } },
      note: "initial",
    });
    expect(rev1.status).toBe("saved");

    // Stale editorB tries to overwrite initial null head.
    const conflictNull = await storage.saveRevision({
      actor: editorB,
      scope: scopeA,
      expectedRevision: null,
      newRevision: "sha256:rev1b",
      sources: { "model.json": { format: "json", text: "{\"v\":1.5}" } },
    });
    expect(conflictNull).toEqual({
      status: "conflict",
      code: "VERSION_CONFLICT",
      expectedRevision: null,
      currentRevision: "sha256:rev1",
    });

    const rev2 = await storage.saveRevision({
      actor: editorA,
      scope: scopeA,
      expectedRevision: "sha256:rev1",
      newRevision: "sha256:rev2",
      sources: { "model.json": { format: "json", text: "{\"v\":2}" } },
    });
    expect(rev2.status).toBe("saved");

    // Stale editorB tries to save against rev1 after rev2 won.
    const conflictStale = await storage.saveRevision({
      actor: editorB,
      scope: scopeA,
      expectedRevision: "sha256:rev1",
      newRevision: "sha256:rev3",
      sources: { "model.json": { format: "json", text: "{\"v\":3}" } },
    });
    expect(conflictStale).toEqual({
      status: "conflict",
      code: "VERSION_CONFLICT",
      expectedRevision: "sha256:rev1",
      currentRevision: "sha256:rev2",
    });

    const listed = await storage.listRevisions({ actor: editorA, scope: scopeA });
    expect(listed.map((item) => item.revision)).toEqual(["sha256:rev2", "sha256:rev1"]);
    expect((await storage.readRevision({ actor: editorA, scope: scopeA, revision: "sha256:rev1" }))?.sources["model.json"]?.text).toBe("{\"v\":1}");
  });

  it("denies cross-tenant access, non-workforce actors, and missing write permission fail-closed", async () => {
    const storage = new MemoryStudioStorage();
    await expect(
      storage.readDraft({ actor: staff(), scope: scopeB, draftId: "draft-1" }),
    ).rejects.toMatchObject({ code: "TENANT_REQUIRED" });

    await expect(
      storage.saveDraft({
        actor: staff({ actorKind: "portal_user", portalTenantId: "pt", portalAppId: "app" }),
        scope: scopeA,
        draftId: "draft-1",
        baseRevision: null,
        sources: {},
      }),
    ).rejects.toBeInstanceOf(ActorContextError);

    await expect(
      storage.saveDraft({
        actor: staff({ permissions: [STUDIO_READ_PERMISSION] }),
        scope: scopeA,
        draftId: "draft-1",
        baseRevision: null,
        sources: {},
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("roundtrips editor layout with CAS protection and rejects invalid coordinates", async () => {
    const storage = new MemoryStudioStorage();
    const actor = staff();

    const saved = await storage.saveEditorLayout({
      actor,
      scope: scopeA,
      expectedRevision: null,
      newRevision: "layout:1",
      positions: { "entity:Invoice": { x: 100, y: 200 } },
    });
    expect(saved.status).toBe("saved");
    expect((await storage.readEditorLayout({ actor, scope: scopeA }))?.positions).toEqual({
      "entity:Invoice": { x: 100, y: 200 },
    });

    const conflict = await storage.saveEditorLayout({
      actor,
      scope: scopeA,
      expectedRevision: "layout:old",
      newRevision: "layout:2",
      positions: { "entity:Invoice": { x: 0, y: 0 } },
    });
    expect(conflict).toEqual({
      status: "conflict",
      code: "VERSION_CONFLICT",
      expectedRevision: "layout:old",
      currentRevision: "layout:1",
    });

    await expect(
      storage.saveEditorLayout({
        actor,
        scope: scopeA,
        expectedRevision: "layout:1",
        newRevision: "layout:bad",
        positions: { bad: { x: Number.NaN, y: 0 } },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
