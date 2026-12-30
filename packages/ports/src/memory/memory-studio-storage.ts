/**
 * In-memory reference implementation of StudioStoragePort for unit and conformance tests.
 * Enforces identical scope, surface, permission, and compare-and-swap rules as D1StudioStorage.
 *
 * License: Apache-2.0
 */

import {
  assertStudioAccess,
  assertStudioToken,
  validateStudioPositions,
  validateStudioSources,
  type StudioCasResult,
  type StudioDraftRecord,
  type StudioEditorLayoutRecord,
  type StudioListRevisionsInput,
  type StudioProjectScope,
  type StudioReadDraftInput,
  type StudioReadLayoutInput,
  type StudioReadRevisionInput,
  type StudioRevisionRecord,
  type StudioRevisionSummary,
  type StudioSaveDraftInput,
  type StudioSaveLayoutInput,
  type StudioSaveRevisionInput,
  type StudioStoragePort,
} from "../studio-storage.js";

function scopeKey(scope: StudioProjectScope): string {
  return JSON.stringify([scope.orgId, scope.workspaceId, scope.projectId]);
}

function draftKey(scope: StudioProjectScope, draftId: string): string {
  return JSON.stringify([scope.orgId, scope.workspaceId, scope.projectId, draftId]);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryStudioStorage implements StudioStoragePort {
  private readonly drafts = new Map<string, StudioDraftRecord>();
  private readonly heads = new Map<string, string>();
  private readonly revisions = new Map<string, StudioRevisionRecord[]>();
  private readonly layouts = new Map<string, StudioEditorLayoutRecord>();

  async readDraft(input: StudioReadDraftInput): Promise<StudioDraftRecord | null> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    const draftId = assertStudioToken(input.draftId, "draftId");
    const found = this.drafts.get(draftKey(scope, draftId));
    return found ? clone(found) : null;
  }

  async saveDraft(input: StudioSaveDraftInput): Promise<StudioDraftRecord> {
    const { actor, scope } = assertStudioAccess(input.actor, input.scope, "write");
    const draftId = assertStudioToken(input.draftId, "draftId");
    const record: StudioDraftRecord = {
      scope,
      draftId,
      baseRevision: input.baseRevision ?? null,
      sources: validateStudioSources(input.sources),
      updatedBy: actor.principalId,
      updatedAt: new Date().toISOString(),
    };
    this.drafts.set(draftKey(scope, draftId), clone(record));
    return clone(record);
  }

  async listRevisions(input: StudioListRevisionsInput): Promise<StudioRevisionSummary[]> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    const limit = input.limit ?? 50;
    const items = this.revisions.get(scopeKey(scope)) ?? [];
    return items.slice(0, Math.max(0, limit)).map((item) => ({
      scope: clone(item.scope),
      revision: item.revision,
      parentRevision: item.parentRevision,
      createdBy: item.createdBy,
      createdAt: item.createdAt,
      ...(item.note !== undefined ? { note: item.note } : {}),
    }));
  }

  async readRevision(input: StudioReadRevisionInput): Promise<StudioRevisionRecord | null> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    const revision = assertStudioToken(input.revision, "revision");
    const found = (this.revisions.get(scopeKey(scope)) ?? []).find((item) => item.revision === revision);
    return found ? clone(found) : null;
  }

  async saveRevision(input: StudioSaveRevisionInput): Promise<StudioCasResult<StudioRevisionRecord>> {
    const { actor, scope } = assertStudioAccess(input.actor, input.scope, "write");
    const newRevision = assertStudioToken(input.newRevision, "newRevision");
    const sources = validateStudioSources(input.sources);
    const key = scopeKey(scope);
    const currentRevision = this.heads.get(key) ?? null;
    if (currentRevision !== input.expectedRevision) {
      return {
        status: "conflict",
        code: "VERSION_CONFLICT",
        expectedRevision: input.expectedRevision,
        currentRevision,
      };
    }
    const existing = this.revisions.get(key) ?? [];
    if (existing.some((item) => item.revision === newRevision)) {
      return {
        status: "conflict",
        code: "VERSION_CONFLICT",
        expectedRevision: input.expectedRevision,
        currentRevision,
      };
    }
    const record: StudioRevisionRecord = {
      scope,
      revision: newRevision,
      parentRevision: currentRevision,
      sources,
      createdBy: actor.principalId,
      createdAt: new Date().toISOString(),
      ...(input.note !== undefined ? { note: input.note } : {}),
    };
    this.heads.set(key, newRevision);
    this.revisions.set(key, [clone(record), ...existing]);
    return { status: "saved", record: clone(record) };
  }

  async readEditorLayout(input: StudioReadLayoutInput): Promise<StudioEditorLayoutRecord | null> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    const found = this.layouts.get(scopeKey(scope));
    return found ? clone(found) : null;
  }

  async saveEditorLayout(input: StudioSaveLayoutInput): Promise<StudioCasResult<StudioEditorLayoutRecord>> {
    const { actor, scope } = assertStudioAccess(input.actor, input.scope, "write");
    const newRevision = assertStudioToken(input.newRevision, "newRevision");
    const positions = validateStudioPositions(input.positions);
    const key = scopeKey(scope);
    const currentRevision = this.layouts.get(key)?.revision ?? null;
    if (currentRevision !== input.expectedRevision) {
      return {
        status: "conflict",
        code: "VERSION_CONFLICT",
        expectedRevision: input.expectedRevision,
        currentRevision,
      };
    }
    const record: StudioEditorLayoutRecord = {
      scope,
      revision: newRevision,
      positions,
      updatedBy: actor.principalId,
      updatedAt: new Date().toISOString(),
    };
    this.layouts.set(key, clone(record));
    return { status: "saved", record: clone(record) };
  }
}
