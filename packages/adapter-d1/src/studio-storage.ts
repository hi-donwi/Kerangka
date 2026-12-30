/**
 * Cloudflare D1 implementation of StudioStoragePort (M1-K11a, Sync Contract 4).
 *
 * Uses atomic D1 `batch()` calls with `_kerangka_guard_version` (`CHECK (ok = 1)`) so two
 * concurrent editors cannot overwrite each other. Zero loopback disk writes, zero Node imports.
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
  type StudioEditorPosition,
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
  type StudioSourceText,
  type StudioStoragePort,
} from "@kerangka/ports";
import type { D1DatabaseLike } from "./d1.js";
import type { Statement } from "./statements.js";
import {
  initStudioStorageSchema,
  isCasConflictError,
  layoutCasStatements,
  revisionCasStatements,
} from "./studio-storage-schema.js";

export { STUDIO_STORAGE_DDL, initStudioStorageSchema } from "./studio-storage-schema.js";

function parseJson<T>(raw: unknown): T {
  return JSON.parse(String(raw)) as T;
}

function copyScope(scope: StudioProjectScope): StudioProjectScope {
  return { orgId: scope.orgId, workspaceId: scope.workspaceId, projectId: scope.projectId };
}

export class D1StudioStorage implements StudioStoragePort {
  private ready?: Promise<void>;

  constructor(private readonly d1: D1DatabaseLike) {
    if (!d1) throw new Error("D1StudioStorage needs a D1 database binding.");
  }

  async initSchema(): Promise<void> {
    if (!this.ready) {
      this.ready = initStudioStorageSchema(this.d1).catch((err: unknown) => {
        this.ready = undefined;
        throw err;
      });
    }
    return this.ready;
  }

  private async runBatch(statements: readonly Statement[]): Promise<void> {
    await this.d1.batch(statements.map((item) => this.d1.prepare(item.sql).bind(...item.params)));
  }

  private async readCurrentToken(table: "_studio_heads" | "_studio_layouts", column: "head_revision" | "revision", scope: StudioProjectScope): Promise<string | null> {
    const row = await this.d1
      .prepare(`SELECT ${column} FROM "${table}" WHERE org_id = ? AND workspace_id = ? AND project_id = ?`)
      .bind(scope.orgId, scope.workspaceId, scope.projectId)
      .first<Record<string, string>>();
    return row ? (row[column] ?? null) : null;
  }

  async readDraft(input: StudioReadDraftInput): Promise<StudioDraftRecord | null> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    const draftId = assertStudioToken(input.draftId, "draftId");
    await this.initSchema();
    const row = await this.d1
      .prepare('SELECT base_revision, sources_json, updated_by, updated_at FROM "_studio_drafts" WHERE org_id = ? AND workspace_id = ? AND project_id = ? AND draft_id = ?')
      .bind(scope.orgId, scope.workspaceId, scope.projectId, draftId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      scope: copyScope(scope),
      draftId,
      baseRevision: (row.base_revision as string | null) ?? null,
      sources: parseJson<Record<string, StudioSourceText>>(row.sources_json),
      updatedBy: String(row.updated_by),
      updatedAt: String(row.updated_at),
    };
  }

  async saveDraft(input: StudioSaveDraftInput): Promise<StudioDraftRecord> {
    const { actor, scope } = assertStudioAccess(input.actor, input.scope, "write");
    const draftId = assertStudioToken(input.draftId, "draftId");
    const sources = validateStudioSources(input.sources);
    const updatedAt = new Date().toISOString();
    await this.initSchema();
    await this.d1
      .prepare(
        `INSERT INTO "_studio_drafts" (org_id, workspace_id, project_id, draft_id, base_revision, sources_json, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (org_id, workspace_id, project_id, draft_id) DO UPDATE SET
           base_revision = excluded.base_revision, sources_json = excluded.sources_json,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .bind(scope.orgId, scope.workspaceId, scope.projectId, draftId, input.baseRevision ?? null, JSON.stringify(sources), actor.principalId, updatedAt)
      .run();
    return { scope: copyScope(scope), draftId, baseRevision: input.baseRevision ?? null, sources, updatedBy: actor.principalId, updatedAt };
  }

  async listRevisions(input: StudioListRevisionsInput): Promise<StudioRevisionSummary[]> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    const limit = Math.max(0, Math.min(input.limit ?? 50, 500));
    await this.initSchema();
    const res = await this.d1
      .prepare('SELECT revision, parent_revision, note, created_by, created_at FROM "_studio_revisions" WHERE org_id = ? AND workspace_id = ? AND project_id = ? ORDER BY rowid DESC LIMIT ?')
      .bind(scope.orgId, scope.workspaceId, scope.projectId, limit)
      .all<Record<string, unknown>>();
    return res.results.map((row) => ({
      scope: copyScope(scope),
      revision: String(row.revision),
      parentRevision: (row.parent_revision as string | null) ?? null,
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      ...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
    }));
  }

  async readRevision(input: StudioReadRevisionInput): Promise<StudioRevisionRecord | null> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    const revision = assertStudioToken(input.revision, "revision");
    await this.initSchema();
    const row = await this.d1
      .prepare('SELECT parent_revision, sources_json, note, created_by, created_at FROM "_studio_revisions" WHERE org_id = ? AND workspace_id = ? AND project_id = ? AND revision = ?')
      .bind(scope.orgId, scope.workspaceId, scope.projectId, revision)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      scope: copyScope(scope),
      revision,
      parentRevision: (row.parent_revision as string | null) ?? null,
      sources: parseJson<Record<string, StudioSourceText>>(row.sources_json),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      ...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
    };
  }

  async saveRevision(input: StudioSaveRevisionInput): Promise<StudioCasResult<StudioRevisionRecord>> {
    const { actor, scope } = assertStudioAccess(input.actor, input.scope, "write");
    const newRevision = assertStudioToken(input.newRevision, "newRevision");
    const sources = validateStudioSources(input.sources);
    const createdAt = new Date().toISOString();
    await this.initSchema();
    try {
      await this.runBatch(
        revisionCasStatements({ scope, expectedRevision: input.expectedRevision, newRevision, sourcesJson: JSON.stringify(sources), note: input.note ?? null, actorId: actor.principalId, createdAt }),
      );
    } catch (err) {
      if (!isCasConflictError(err)) throw err;
      return { status: "conflict", code: "VERSION_CONFLICT", expectedRevision: input.expectedRevision, currentRevision: await this.readCurrentToken("_studio_heads", "head_revision", scope) };
    }
    return {
      status: "saved",
      record: { scope: copyScope(scope), revision: newRevision, parentRevision: input.expectedRevision, sources, createdBy: actor.principalId, createdAt, ...(input.note !== undefined ? { note: input.note } : {}) },
    };
  }

  async readEditorLayout(input: StudioReadLayoutInput): Promise<StudioEditorLayoutRecord | null> {
    const { scope } = assertStudioAccess(input.actor, input.scope, "read");
    await this.initSchema();
    const row = await this.d1
      .prepare('SELECT revision, positions_json, updated_by, updated_at FROM "_studio_layouts" WHERE org_id = ? AND workspace_id = ? AND project_id = ?')
      .bind(scope.orgId, scope.workspaceId, scope.projectId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      scope: copyScope(scope),
      revision: String(row.revision),
      positions: parseJson<Record<string, StudioEditorPosition>>(row.positions_json),
      updatedBy: String(row.updated_by),
      updatedAt: String(row.updated_at),
    };
  }

  async saveEditorLayout(input: StudioSaveLayoutInput): Promise<StudioCasResult<StudioEditorLayoutRecord>> {
    const { actor, scope } = assertStudioAccess(input.actor, input.scope, "write");
    const newRevision = assertStudioToken(input.newRevision, "newRevision");
    const positions = validateStudioPositions(input.positions);
    const updatedAt = new Date().toISOString();
    await this.initSchema();
    try {
      await this.runBatch(
        layoutCasStatements({ scope, expectedRevision: input.expectedRevision, newRevision, positionsJson: JSON.stringify(positions), actorId: actor.principalId, updatedAt }),
      );
    } catch (err) {
      if (!isCasConflictError(err)) throw err;
      return { status: "conflict", code: "VERSION_CONFLICT", expectedRevision: input.expectedRevision, currentRevision: await this.readCurrentToken("_studio_layouts", "revision", scope) };
    }
    return { status: "saved", record: { scope: copyScope(scope), revision: newRevision, positions, updatedBy: actor.principalId, updatedAt } };
  }
}
