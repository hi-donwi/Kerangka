/**
 * Focused tests for D1StudioStorage (M1-K11a, Sync Contract 4).
 * Acceptance: U03/U06/U54 (atomic CAS, tenant isolation, workforce surface, layout roundtrip, no node:* imports).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ActorContextError,
  STUDIO_READ_PERMISSION,
  STUDIO_WRITE_PERMISSION,
  type ActorContext,
  type StudioProjectScope,
} from "@kerangka/ports";
import { D1StudioStorage } from "../src/index.js";
import { FakeD1Database } from "./fake-d1.js";

const scopeA: StudioProjectScope = { orgId: "org-alpha", workspaceId: "ws-1", projectId: "proj-f01" };
const scopeB: StudioProjectScope = { orgId: "org-beta", workspaceId: "ws-1", projectId: "proj-f01" };

const staff = (overrides: Partial<ActorContext> = {}): ActorContext => ({
  actorKind: "workforce",
  principalId: "editor-1",
  orgId: "org-alpha",
  workspaceId: "ws-1",
  portalTenantId: null,
  portalAppId: null,
  linkedPartyId: null,
  roles: ["builder"],
  unitIds: [],
  policyVersion: "2026-12-29",
  permissions: [STUDIO_READ_PERMISSION, STUDIO_WRITE_PERMISSION],
  ...overrides,
});

describe("D1StudioStorage (M1-K11a)", () => {
  it("prevents two concurrent editors from overwriting each other (atomic CAS rollback)", async () => {
    const storage = new D1StudioStorage(new FakeD1Database());
    const editorA = staff({ principalId: "editor-a" });
    const editorB = staff({ principalId: "editor-b" });

    // First race on initial null head: exactly one wins, one gets VERSION_CONFLICT.
    const [first, second] = await Promise.all([
      storage.saveRevision({
        actor: editorA,
        scope: scopeA,
        expectedRevision: null,
        newRevision: "sha256:a1",
        sources: { "model.json": { format: "json", text: "{\"by\":\"a\"}" } },
      }),
      storage.saveRevision({
        actor: editorB,
        scope: scopeA,
        expectedRevision: null,
        newRevision: "sha256:b1",
        sources: { "model.json": { format: "json", text: "{\"by\":\"b\"}" } },
      }),
    ]);

    const winners = [first, second].filter((r) => r.status === "saved");
    const losers = [first, second].filter((r) => r.status === "conflict");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winningRev = winners[0]!.status === "saved" ? winners[0]!.record.revision : "";
    expect(losers[0]).toMatchObject({ status: "conflict", code: "VERSION_CONFLICT", currentRevision: winningRev });

    // Losing revision must not be partially committed to _studio_revisions.
    const losingRev = winningRev === "sha256:a1" ? "sha256:b1" : "sha256:a1";
    expect(await storage.readRevision({ actor: editorA, scope: scopeA, revision: losingRev })).toBeNull();

    // Advance from winning head, then verify stale expectedRevision is rejected atomically.
    const next = await storage.saveRevision({
      actor: editorA,
      scope: scopeA,
      expectedRevision: winningRev,
      newRevision: "sha256:v2",
      sources: { "model.json": { format: "json", text: "{\"v\":2}" } },
      note: "updated",
    });
    expect(next.status).toBe("saved");

    const stale = await storage.saveRevision({
      actor: editorB,
      scope: scopeA,
      expectedRevision: winningRev,
      newRevision: "sha256:stale",
      sources: { "model.json": { format: "json", text: "{\"stale\":true}" } },
    });
    expect(stale).toEqual({
      status: "conflict",
      code: "VERSION_CONFLICT",
      expectedRevision: winningRev,
      currentRevision: "sha256:v2",
    });
    expect(await storage.readRevision({ actor: editorA, scope: scopeA, revision: "sha256:stale" })).toBeNull();
    expect((await storage.listRevisions({ actor: editorA, scope: scopeA })).map((r) => r.revision)).toEqual(["sha256:v2", winningRev]);
  });

  it("isolates drafts, revisions, and layouts per org/workspace and denies unauthorized actors", async () => {
    const d1 = new FakeD1Database();
    const storage = new D1StudioStorage(d1);
    const alpha = staff();
    const beta = staff({ orgId: "org-beta" });

    await storage.saveDraft({
      actor: alpha,
      scope: scopeA,
      draftId: "shared-id",
      baseRevision: null,
      sources: { "model.json": { format: "json", text: "{\"org\":\"alpha\"}" } },
    });
    expect(await storage.readDraft({ actor: beta, scope: scopeB, draftId: "shared-id" })).toBeNull();

    // Cross-tenant read/write denied fail-closed.
    await expect(storage.readDraft({ actor: alpha, scope: scopeB, draftId: "shared-id" })).rejects.toMatchObject({ code: "TENANT_REQUIRED" });
    await expect(
      storage.saveRevision({ actor: beta, scope: scopeA, expectedRevision: null, newRevision: "rev-x", sources: {} }),
    ).rejects.toMatchObject({ code: "TENANT_REQUIRED" });

    // Non-workforce actors denied fail-closed.
    await expect(
      storage.readEditorLayout({
        actor: staff({ actorKind: "portal_user", portalTenantId: "pt-1", portalAppId: "app-1" }),
        scope: scopeA,
      }),
    ).rejects.toBeInstanceOf(ActorContextError);
    await expect(
      storage.readEditorLayout({
        actor: staff({ actorKind: "anonymous" }),
        scope: scopeA,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // Read-only workforce actor can read draft but cannot write.
    const reader = staff({ permissions: [STUDIO_READ_PERMISSION] });
    expect((await storage.readDraft({ actor: reader, scope: scopeA, draftId: "shared-id" }))?.draftId).toBe("shared-id");
    await expect(
      storage.saveDraft({ actor: reader, scope: scopeA, draftId: "shared-id", baseRevision: null, sources: {} }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("roundtrips editor layout in D1 with CAS conflict detection", async () => {
    const storage = new D1StudioStorage(new FakeD1Database());
    const editor = staff();
    expect(await storage.readEditorLayout({ actor: editor, scope: scopeA })).toBeNull();

    const first = await storage.saveEditorLayout({
      actor: editor,
      scope: scopeA,
      expectedRevision: null,
      newRevision: "layout:1",
      positions: { "entity:Lead": { x: 40, y: 80 } },
    });
    expect(first.status).toBe("saved");
    expect((await storage.readEditorLayout({ actor: editor, scope: scopeA }))?.positions).toEqual({
      "entity:Lead": { x: 40, y: 80 },
    });

    const stale = await storage.saveEditorLayout({
      actor: editor,
      scope: scopeA,
      expectedRevision: "layout:old",
      newRevision: "layout:2",
      positions: { "entity:Lead": { x: 0, y: 0 } },
    });
    expect(stale).toEqual({
      status: "conflict",
      code: "VERSION_CONFLICT",
      expectedRevision: "layout:old",
      currentRevision: "layout:1",
    });

    const updated = await storage.saveEditorLayout({
      actor: editor,
      scope: scopeA,
      expectedRevision: "layout:1",
      newRevision: "layout:2",
      positions: { "entity:Lead": { x: 120, y: 240 } },
    });
    expect(updated.status).toBe("saved");
    expect((await storage.readEditorLayout({ actor: editor, scope: scopeA }))?.revision).toBe("layout:2");
  });

  it("has zero node:* static imports in portable studio storage source files", () => {
    const files = [
      resolve(__dirname, "../src/studio-storage.ts"),
      resolve(__dirname, "../src/studio-storage-schema.ts"),
      resolve(__dirname, "../../ports/src/studio-storage.ts"),
      resolve(__dirname, "../../ports/src/memory/memory-studio-storage.ts"),
      resolve(__dirname, "../../uidl-projector/src/actor-scope.ts"),
      resolve(__dirname, "../../uidl-projector/src/action-form.ts"),
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content, file).not.toMatch(/from\s+["']node:/);
    }
  });
});
