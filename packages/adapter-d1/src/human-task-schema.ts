/**
 * Schema DDL, row mapper, and atomic CAS SQL helpers for D1HumanTaskStore (M2-K07).
 * License: Apache-2.0
 */

import type { HumanTask, HumanTaskScope, HumanTaskStatus } from "@kerangka/ports";
import type { D1DatabaseLike } from "./d1.js";
import { execSqlScript } from "./ddl.js";
import { ensureInternalTables, guardStatement } from "./shared-tables.js";
import type { Statement } from "./statements.js";

export { isCasConflictError } from "./studio-storage-schema.js";

export const HUMAN_TASKS_DDL = `
CREATE TABLE IF NOT EXISTS "_human_tasks" (
  org_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  form_kind TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL,
  assignee_id TEXT,
  due_at TEXT,
  escalated_to TEXT,
  decision TEXT,
  reason TEXT,
  receipt_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, id)
);
CREATE INDEX IF NOT EXISTS "_human_tasks_status_idx"
  ON "_human_tasks" (org_id, workspace_id, status, due_at);
`;

export async function initHumanTaskSchema(d1: D1DatabaseLike): Promise<void> {
  await ensureInternalTables(d1);
  await execSqlScript(d1, HUMAN_TASKS_DDL);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export function rowToHumanTask(row: Record<string, unknown>): HumanTask {
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    workspaceId: String(row.workspace_id),
    formKind: String(row.form_kind),
    subjectRef: String(row.subject_ref),
    generation: Number(row.generation),
    version: Number(row.version),
    status: String(row.status) as HumanTaskStatus,
    assigneeId: nullableText(row.assignee_id),
    dueAt: nullableText(row.due_at),
    escalatedTo: nullableText(row.escalated_to),
    decision: nullableText(row.decision),
    reason: nullableText(row.reason),
    receiptRef: nullableText(row.receipt_ref),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export interface TaskCasStatementParams {
  readonly scope: HumanTaskScope;
  readonly taskId: string;
  readonly expectedGeneration: number;
  readonly expectedVersion: number;
  readonly allowedStatuses: readonly HumanTaskStatus[];
  readonly setClauses: readonly string[];
  readonly setParams: readonly unknown[];
  readonly updatedAt: string;
  readonly extraWhere?: string;
  readonly extraWhereParams?: readonly unknown[];
}

export function buildTaskCasStatements(params: TaskCasStatementParams): Statement[] {
  const placeholders = params.allowedStatuses.map(() => "?").join(", ");
  const extra = params.extraWhere ? ` AND ${params.extraWhere}` : "";
  const extraParams = params.extraWhereParams ?? [];
  const whereSql =
    `org_id = ? AND workspace_id = ? AND id = ? AND generation = ? AND version = ? AND status IN (${placeholders})${extra}`;
  const whereParams = [
    params.scope.orgId,
    params.scope.workspaceId,
    params.taskId,
    params.expectedGeneration,
    params.expectedVersion,
    ...params.allowedStatuses,
    ...extraParams,
  ];
  const assignments = [...params.setClauses, "version = version + 1", "updated_at = ?"].join(", ");
  return [
    guardStatement("version", `EXISTS (SELECT 1 FROM "_human_tasks" WHERE ${whereSql})`, whereParams),
    {
      sql: `UPDATE "_human_tasks" SET ${assignments} WHERE ${whereSql} RETURNING *`,
      params: [...params.setParams, params.updatedAt, ...whereParams],
    },
  ];
}

export function readOptionalTaskText(value: unknown, field: string, assertText: (v: unknown, f: string) => string): string | null {
  return value !== null && value !== undefined && value !== "" ? assertText(value, field) : null;
}

export function buildTaskListQuery(input: {
  orgId: string;
  workspaceId: string;
  status?: string;
  formKind?: string;
  assigneeId?: string;
  limit?: number;
}): { sql: string; params: unknown[] } {
  const clauses = ["org_id = ?", "workspace_id = ?"];
  const params: unknown[] = [input.orgId, input.workspaceId];
  if (input.status !== undefined) { clauses.push("status = ?"); params.push(input.status); }
  if (input.formKind !== undefined) { clauses.push("form_kind = ?"); params.push(input.formKind); }
  if (input.assigneeId !== undefined) { clauses.push("assignee_id = ?"); params.push(input.assigneeId); }
  params.push(Math.max(0, input.limit ?? 50));
  return {
    sql: `SELECT * FROM "_human_tasks" WHERE ${clauses.join(" AND ")} ORDER BY (due_at IS NULL) ASC, due_at ASC, created_at ASC LIMIT ?`,
    params,
  };
}
