/**
 * Cloudflare D1 adapter implementing HumanTaskPort with atomic CAS batches (M2-K07).
 * Uses guardStatement + CHECK(ok = 1) so stale version/generation or invalid transitions
 * abort and roll back cleanly. Zero Node imports.
 * License: Apache-2.0
 */

import {
  CLAIMABLE_STATUSES,
  DECIDABLE_STATUSES,
  ESCALATABLE_STATUSES,
  HumanTaskConflictError,
  assertHumanTaskAccess,
  assertOptionalIso,
  assertPositiveInt,
  assertTaskAssigneeOrAdmin,
  assertTaskText,
  isTaskAdmin,
  taskConflict,
  type ActorContext,
  type HumanTask,
  type HumanTaskCasResult,
  type HumanTaskClaimInput,
  type HumanTaskCreateInput,
  type HumanTaskDecideInput,
  type HumanTaskEscalateInput,
  type HumanTaskGetInput,
  type HumanTaskListInput,
  type HumanTaskPort,
  type HumanTaskReleaseInput,
  type HumanTaskScope,
} from "@kerangka/ports";
import type { D1DatabaseLike } from "./d1.js";
import {
  buildTaskCasStatements,
  buildTaskListQuery,
  initHumanTaskSchema,
  isCasConflictError,
  readOptionalTaskText,
  rowToHumanTask,
  type TaskCasStatementParams,
} from "./human-task-schema.js";

export { HUMAN_TASKS_DDL, initHumanTaskSchema } from "./human-task-schema.js";

function parseCasTarget(input: { taskId: string; expectedGeneration: number; expectedVersion: number }) {
  return {
    taskId: assertTaskText(input.taskId, "taskId"),
    expectedGeneration: assertPositiveInt(input.expectedGeneration, "expectedGeneration"),
    expectedVersion: assertPositiveInt(input.expectedVersion, "expectedVersion"),
  };
}

export class D1HumanTaskStore implements HumanTaskPort {
  private ready?: Promise<void>;

  constructor(private readonly d1: D1DatabaseLike) {
    if (!d1) throw new Error("D1HumanTaskStore needs a D1 database binding.");
  }

  async initSchema(): Promise<void> {
    if (!this.ready) {
      this.ready = initHumanTaskSchema(this.d1).catch((err: unknown) => {
        this.ready = undefined;
        throw err;
      });
    }
    return this.ready;
  }

  private async readRow(scope: HumanTaskScope, taskId: string): Promise<Record<string, unknown> | null> {
    return this.d1
      .prepare('SELECT * FROM "_human_tasks" WHERE org_id = ? AND workspace_id = ? AND id = ?')
      .bind(scope.orgId, scope.workspaceId, taskId)
      .first<Record<string, unknown>>();
  }

  private async conflictFromStore(scope: HumanTaskScope, taskId: string, expectedGeneration: number, expectedVersion: number): Promise<HumanTaskCasResult> {
    const current = await this.readRow(scope, taskId);
    return taskConflict(expectedGeneration, expectedVersion, current ? rowToHumanTask(current) : null);
  }

  private async runCas(params: TaskCasStatementParams): Promise<HumanTaskCasResult> {
    const statements = buildTaskCasStatements(params);
    try {
      const results = await this.d1.batch<Record<string, unknown>>(
        statements.map((item) => this.d1.prepare(item.sql).bind(...item.params))
      );
      const updated = results[1]?.results[0];
      if (!updated) return this.conflictFromStore(params.scope, params.taskId, params.expectedGeneration, params.expectedVersion);
      return { status: "updated", task: rowToHumanTask(updated) };
    } catch (err) {
      if (!isCasConflictError(err)) throw err;
      return this.conflictFromStore(params.scope, params.taskId, params.expectedGeneration, params.expectedVersion);
    }
  }

  private async checkAssigneeIfClaimed(scope: HumanTaskScope, taskId: string, actor: ActorContext, action: string): Promise<void> {
    const row = await this.readRow(scope, taskId);
    if (row) assertTaskAssigneeOrAdmin(rowToHumanTask(row), actor, action);
  }

  async create(input: HumanTaskCreateInput): Promise<HumanTask> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    const id = assertTaskText(input.id, "id");
    const formKind = assertTaskText(input.formKind, "formKind");
    const subjectRef = assertTaskText(input.subjectRef, "subjectRef");
    const generation = input.generation !== undefined ? assertPositiveInt(input.generation, "generation") : 1;
    const dueAt = assertOptionalIso(input.dueAt, "dueAt");
    const reason = readOptionalTaskText(input.reason, "reason", assertTaskText);
    const receiptRef = readOptionalTaskText(input.receiptRef, "receiptRef", assertTaskText);
    const now = new Date().toISOString();
    await this.initSchema();
    try {
      await this.d1
        .prepare(
          `INSERT INTO "_human_tasks"
           (org_id, workspace_id, id, form_kind, subject_ref, generation, version, status, assignee_id, due_at, escalated_to, decision, reason, receipt_ref, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, 'open', NULL, ?, NULL, NULL, ?, ?, ?, ?)`
        )
        .bind(scope.orgId, scope.workspaceId, id, formKind, subjectRef, generation, dueAt, reason, receiptRef, now, now)
        .run();
    } catch (err) {
      if (isCasConflictError(err)) throw new HumanTaskConflictError(`HumanTask '${id}' already exists.`);
      throw err;
    }
    return { id, orgId: scope.orgId, workspaceId: scope.workspaceId, formKind, subjectRef, generation, version: 1, status: "open", assigneeId: null, dueAt, escalatedTo: null, decision: null, reason, receiptRef, createdAt: now, updatedAt: now };
  }

  async get(input: HumanTaskGetInput): Promise<HumanTask | null> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    await this.initSchema();
    const row = await this.readRow(scope, assertTaskText(input.taskId, "taskId"));
    return row ? rowToHumanTask(row) : null;
  }

  async list(input: HumanTaskListInput): Promise<HumanTask[]> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    await this.initSchema();
    const { sql, params } = buildTaskListQuery({ ...scope, status: input.status, formKind: input.formKind, assigneeId: input.assigneeId, limit: input.limit });
    const result = await this.d1.prepare(sql).bind(...params).all<Record<string, unknown>>();
    return result.results.map(rowToHumanTask);
  }

  async claim(input: HumanTaskClaimInput): Promise<HumanTaskCasResult> {
    const { actor, scope } = assertHumanTaskAccess(input.actor, input.scope);
    await this.initSchema();
    return this.runCas({
      scope,
      ...parseCasTarget(input),
      allowedStatuses: CLAIMABLE_STATUSES,
      setClauses: ["status = 'claimed'", "assignee_id = ?"],
      setParams: [actor.principalId],
      updatedAt: new Date().toISOString(),
    });
  }

  async release(input: HumanTaskReleaseInput): Promise<HumanTaskCasResult> {
    const { actor, scope } = assertHumanTaskAccess(input.actor, input.scope);
    const target = parseCasTarget(input);
    await this.initSchema();
    await this.checkAssigneeIfClaimed(scope, target.taskId, actor, "release");
    const extra = isTaskAdmin(actor) ? {} : { extraWhere: "assignee_id = ?", extraWhereParams: [actor.principalId] };
    return this.runCas({ scope, ...target, allowedStatuses: ["claimed"], setClauses: ["status = 'open'", "assignee_id = NULL"], setParams: [], updatedAt: new Date().toISOString(), ...extra });
  }

  async escalate(input: HumanTaskEscalateInput): Promise<HumanTaskCasResult> {
    const { scope } = assertHumanTaskAccess(input.actor, input.scope);
    await this.initSchema();
    return this.runCas({
      scope,
      ...parseCasTarget(input),
      allowedStatuses: ESCALATABLE_STATUSES,
      setClauses: ["status = 'escalated'", "assignee_id = NULL", "escalated_to = ?", "reason = COALESCE(?, reason)"],
      setParams: [assertTaskText(input.escalatedTo, "escalatedTo"), readOptionalTaskText(input.reason, "reason", assertTaskText)],
      updatedAt: new Date().toISOString(),
    });
  }

  async decide(input: HumanTaskDecideInput): Promise<HumanTaskCasResult> {
    const { actor, scope } = assertHumanTaskAccess(input.actor, input.scope);
    const target = parseCasTarget(input);
    const decision = assertTaskText(input.decision, "decision");
    await this.initSchema();
    await this.checkAssigneeIfClaimed(scope, target.taskId, actor, "decide");
    const extra = isTaskAdmin(actor) ? {} : { extraWhere: "(status != 'claimed' OR assignee_id = ?)", extraWhereParams: [actor.principalId] };
    return this.runCas({
      scope,
      ...target,
      allowedStatuses: DECIDABLE_STATUSES,
      setClauses: ["status = 'decided'", "decision = ?", "reason = COALESCE(?, reason)", "receipt_ref = COALESCE(?, receipt_ref)"],
      setParams: [decision, readOptionalTaskText(input.reason, "reason", assertTaskText), readOptionalTaskText(input.receiptRef, "receiptRef", assertTaskText)],
      updatedAt: new Date().toISOString(),
      ...extra,
    });
  }
}
