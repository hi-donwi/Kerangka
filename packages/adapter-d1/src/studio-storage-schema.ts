/**
 * Schema DDL and CAS SQL statement helpers for D1StudioStorage (M1-K11a).
 *
 * License: Apache-2.0
 */

import type { StudioProjectScope } from "@kerangka/ports";
import type { D1DatabaseLike } from "./d1.js";
import { execSqlScript } from "./ddl.js";
import { ensureInternalTables, guardStatement } from "./shared-tables.js";
import type { Statement } from "./statements.js";

export const STUDIO_STORAGE_DDL = `
CREATE TABLE IF NOT EXISTS "_studio_heads" (
  org_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  head_revision TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS "_studio_revisions" (
  org_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  parent_revision TEXT,
  sources_json TEXT NOT NULL,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, project_id, revision)
);
CREATE TABLE IF NOT EXISTS "_studio_drafts" (
  org_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  base_revision TEXT,
  sources_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, project_id, draft_id)
);
CREATE TABLE IF NOT EXISTS "_studio_layouts" (
  org_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  positions_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, project_id)
);
`;

export async function initStudioStorageSchema(d1: D1DatabaseLike): Promise<void> {
  await ensureInternalTables(d1);
  await execSqlScript(d1, STUDIO_STORAGE_DDL);
}

export function isCasConflictError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /CHECK constraint failed|_kerangka_guard_version|UNIQUE constraint failed|PRIMARY KEY/i.test(message);
}

export function revisionCasStatements(params: {
  scope: StudioProjectScope;
  expectedRevision: string | null;
  newRevision: string;
  sourcesJson: string;
  note: string | null;
  actorId: string;
  createdAt: string;
}): Statement[] {
  const { scope, expectedRevision, newRevision, sourcesJson, note, actorId, createdAt } = params;
  const headStatements: Statement[] =
    expectedRevision === null
      ? [
          {
            sql: `INSERT INTO "_studio_heads" (org_id, workspace_id, project_id, head_revision, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
            params: [scope.orgId, scope.workspaceId, scope.projectId, newRevision, actorId, createdAt],
          },
        ]
      : [
          guardStatement(
            "version",
            'EXISTS (SELECT 1 FROM "_studio_heads" WHERE org_id = ? AND workspace_id = ? AND project_id = ? AND head_revision = ?)',
            [scope.orgId, scope.workspaceId, scope.projectId, expectedRevision],
          ),
          {
            sql: `UPDATE "_studio_heads" SET head_revision = ?, updated_by = ?, updated_at = ?
                  WHERE org_id = ? AND workspace_id = ? AND project_id = ? AND head_revision = ?`,
            params: [newRevision, actorId, createdAt, scope.orgId, scope.workspaceId, scope.projectId, expectedRevision],
          },
        ];
  return [
    ...headStatements,
    {
      sql: `INSERT INTO "_studio_revisions" (org_id, workspace_id, project_id, revision, parent_revision, sources_json, note, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [scope.orgId, scope.workspaceId, scope.projectId, newRevision, expectedRevision, sourcesJson, note, actorId, createdAt],
    },
  ];
}

export function layoutCasStatements(params: {
  scope: StudioProjectScope;
  expectedRevision: string | null;
  newRevision: string;
  positionsJson: string;
  actorId: string;
  updatedAt: string;
}): Statement[] {
  const { scope, expectedRevision, newRevision, positionsJson, actorId, updatedAt } = params;
  if (expectedRevision === null) {
    return [
      {
        sql: `INSERT INTO "_studio_layouts" (org_id, workspace_id, project_id, revision, positions_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: [scope.orgId, scope.workspaceId, scope.projectId, newRevision, positionsJson, actorId, updatedAt],
      },
    ];
  }
  return [
    guardStatement(
      "version",
      'EXISTS (SELECT 1 FROM "_studio_layouts" WHERE org_id = ? AND workspace_id = ? AND project_id = ? AND revision = ?)',
      [scope.orgId, scope.workspaceId, scope.projectId, expectedRevision],
    ),
    {
      sql: `UPDATE "_studio_layouts" SET revision = ?, positions_json = ?, updated_by = ?, updated_at = ?
            WHERE org_id = ? AND workspace_id = ? AND project_id = ? AND revision = ?`,
      params: [newRevision, positionsJson, actorId, updatedAt, scope.orgId, scope.workspaceId, scope.projectId, expectedRevision],
    },
  ];
}
